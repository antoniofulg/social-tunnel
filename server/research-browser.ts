// Drives the research Chrome over its private CDP pipe. The browser is told to do four things only:
// open a tab, load a URL, scroll, and run one of the fixed read scripts below.
import type { Readable, Writable } from "node:stream";
import { LIMITS } from "./research-core";

type Json = Record<string, any>;

// Every command this module may send. There is no input, click, form, upload or cookie command here.
export const CDP_METHODS = new Set(["Target.setAutoAttach", "Target.createTarget", "Target.closeTarget", "Fetch.enable", "Fetch.continueRequest",
  "Fetch.failRequest", "Network.enable", "Page.enable", "Page.navigate", "Page.stopLoading", "Runtime.runIfWaitingForDebugger", "Runtime.evaluate"]);

const SCROLL = "window.scrollBy(0, Math.max(600, window.innerHeight * 2)); true";
const PAGE = `(() => ({
  title: String(document.title || ""),
  text: String(document.body ? document.body.innerText : "").slice(0, ${LIMITS.pageChars}),
  path: location.pathname,
  href: location.href,
  password: !!document.querySelector('input[type="password"]'),
}))()`;
// Ad Library cards carry no stable markup, so each is found by its "Library ID" line and read as text.
const ADS = `(() => {
  const ID = /(?:Library ID|Identifica\\u00e7\\u00e3o da biblioteca|ID da biblioteca)\\s*:?\\s*(\\d{6,20})/i;
  const START = /(?:Started running on|Veicula\\u00e7\\u00e3o iniciada em)\\s+([^\\n|]{3,40})/i;
  const NOISE = /^(Active|Inactive|Ativo|Inativo|Platforms|Plataformas|Sponsored|Patrocinado|Open Dropdown|Abrir menu suspenso|See ad details|See summary details|Ver detalhes do an\\u00fancio|Ver detalhes do resumo|EU transparency|Transpar\\u00eancia na UE|This ad has multiple versions|Este an\\u00fancio tem v\\u00e1rias vers\\u00f5es|\\d+ ads use this creative and text.*)$/i;
  const own = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("");
  const marks = [...document.querySelectorAll("span, div")].filter((el) => ID.test(own(el)));
  const count = (el) => marks.filter((m) => el.contains(m)).length;
  const ads = [];
  for (const mark of marks) {
    let card = mark;
    // Climb to the card: stop before an ancestor that holds another ad, the page's own search box or navigation, or the whole page.
    const outside = (el) => el === document.body || count(el) !== 1 || !!el.querySelector('input, nav, [role="navigation"], [role="banner"], [role="search"]') || String(el.innerText || "").length > 4000 || /(^|\\n)~?[\\d.,]+ (results|resultados)/i.test(String(el.innerText || ""));
    while (card.parentElement && !outside(card.parentElement)) card = card.parentElement;
    const text = String(card.innerText || "");
    const page = [...card.querySelectorAll("a[href]")].map((a) => String(a.innerText || "").trim()).find((t) => t.length > 0) || "";
    let domain = "";
    for (const a of card.querySelectorAll("a[href]")) {
      try {
        const href = new URL(a.href);
        const out = href.hostname.startsWith("l.") && href.searchParams.get("u") ? new URL(href.searchParams.get("u")) : href;
        if (!/(^|\\.)(facebook|instagram|fb)\\.com$/.test(out.hostname)) { domain = out.hostname; break; }
      } catch {}
    }
    const platforms = ["Facebook", "Instagram", "Messenger", "Audience Network", "Threads"].filter((p) => card.querySelector('[aria-label="' + p + '"]'));
    const body = text.split("\\n").map((l) => l.replace(/[\\u200b-\\u200f\\u2060\\ufeff]/g, "").trim()).filter((l) => l && !ID.test(l) && !START.test(l) && !NOISE.test(l) && l !== page).join("\\n");
    ads.push({ id: ID.exec(own(mark))[1], page_name: page, started: (START.exec(text) || [])[1] || "", platforms, text: body, link_domain: domain });
    if (ads.length >= ${LIMITS.ads}) break;
  }
  const total = /~?\\s*([\\d.,]+)\\s+(?:results|resultados)/i.exec(String(document.body ? document.body.innerText : "").slice(0, 20000));
  return { ads, total: total ? total[1] : "", path: location.pathname, href: location.href, password: !!document.querySelector('input[type="password"]') };
})()`;
export const SCRIPTS = { scroll: SCROLL, page: PAGE, ads: ADS } as const;
const FIXED_SCRIPTS = new Set<string>(Object.values(SCRIPTS));

export type Visit =
  | { kind: "ok"; value: Json }
  | { kind: "tunnel_down" | "timeout" | "blocked_by_site" | "off_list" | "internal" };

export interface BrowserOptions {
  input: Writable;
  output: Readable;
  // True when the browser may request this URL. A throw fails the request and the visit.
  allowed(url: string): boolean;
  proxyPorts(): readonly number[];
  loadMs?: number;
  settleMs?: number;
  // How long a 403 document gets to replace itself: a site's own browser check reloads the page.
  checkMs?: number;
  callMs?: number;
  onLost?(): void;
}

interface Tab { targetId?: string; sessionId?: string; wake: () => void; loads: number; documents: number; document?: Json; poisoned: boolean }

const MAX_FRAME = 8 * 1024 * 1024;
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export function openResearchBrowser(options: BrowserOptions) {
  const loadMs = options.loadMs ?? LIMITS.loadMs;
  const settleMs = options.settleMs ?? 1500;
  const callMs = options.callMs ?? 10_000;
  const checkMs = options.checkMs ?? 12_000;
  let next = 0;
  let lost = false;
  let frame: Buffer = Buffer.alloc(0);
  const pending = new Map<number, (reply: Json | null) => void>();
  // The one tab a visit owns: its target, its session once attached, and what its load reported.
  let tab: Tab | undefined;
  // Filtered, running page targets by id. Chrome may announce a tab before it answers the call that made it.
  const sessions = new Map<string, string>();
  let announced = () => {};

  const drop = () => {
    if (lost) return;
    lost = true;
    for (const resolve of pending.values()) resolve(null);
    pending.clear();
    options.onLost?.();
  };
  options.output.once("end", drop);
  options.output.once("error", drop);
  options.input.once("error", drop);

  function send(method: string, params: Json = {}, sessionId?: string): Promise<Json | null> {
    if (!CDP_METHODS.has(method) || (method === "Runtime.evaluate" && !FIXED_SCRIPTS.has(params.expression))) throw new Error(`refused browser command ${method}`);
    if (lost) return Promise.resolve(null);
    const id = ++next;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { pending.delete(id); resolve(null); }, callMs);
      pending.set(id, (reply) => { clearTimeout(timer); resolve(reply); });
      options.input.write(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + "\0");
    });
  }

  // Every request of every target stops here first. Anything the rule does not allow is failed.
  function judge(params: Json, sessionId: string | undefined) {
    let pass = false;
    try { pass = options.allowed(String(params.request?.url)); } catch { if (tab) tab.poisoned = true; }
    void send(pass ? "Fetch.continueRequest" : "Fetch.failRequest", pass ? { requestId: params.requestId } : { requestId: params.requestId, errorReason: "BlockedByClient" }, sessionId);
  }

  async function adopt(params: Json) {
    const sessionId: string = params.sessionId;
    const info: Json = params.targetInfo ?? {};
    // A page opened by a page is a popup: close it unread.
    if (info.type === "page" && info.openerId) { void send("Target.closeTarget", { targetId: info.targetId }); return; }
    const filtered = await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);
    // A target that cannot be filtered may not run at all.
    if (!filtered) { void send("Target.closeTarget", { targetId: info.targetId }); return; }
    // Its own workers and frames must be caught too, or it may not run either.
    if (!(await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId)) ||
        !(await send("Runtime.runIfWaitingForDebugger", {}, sessionId))) { void send("Target.closeTarget", { targetId: info.targetId }); return; }
    if (info.type === "page" && typeof info.targetId === "string") { sessions.set(info.targetId, sessionId); announced(); }
  }

  function event(message: Json) {
    const { method, params = {}, sessionId } = message;
    if (method === "Fetch.requestPaused") judge(params, sessionId);
    else if (method === "Target.attachedToTarget") void adopt(params);
    else if (method === "Target.detachedFromTarget") { for (const [target, session] of sessions) if (session === params.sessionId) sessions.delete(target); }
    else if (tab && sessionId === tab.sessionId) {
      if (method === "Page.loadEventFired") { tab.loads++; tab.wake(); }
      // The main document: where it came from and what the site answered.
      else if (method === "Network.responseReceived" && params.type === "Document" && params.frameId === tab.targetId) { tab.document = params.response; tab.documents++; tab.wake(); }
    }
  }

  options.output.on("data", (chunk: Buffer) => {
    let start = 0;
    while (!lost && start < chunk.length) {
      const end = chunk.indexOf(0, start);
      const data = chunk.subarray(start, end < 0 ? chunk.length : end);
      if (frame.length + data.length > MAX_FRAME) return drop();
      if (end < 0) { frame = Buffer.concat([frame, data]); return; }
      let message: Json;
      try { message = JSON.parse(frame.length ? Buffer.concat([frame, data]).toString() : data.toString()); } catch { return drop(); }
      frame = Buffer.alloc(0);
      start = end + 1;
      if (typeof message.id === "number") pending.get(message.id)?.(message.error ? null : message.result ?? {}), pending.delete(message.id);
      else if (typeof message.method === "string") event(message);
    }
  });

  const ready = send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

  async function visit(url: string, read: "page" | "ads", scrolls: number): Promise<Visit> {
    if (tab || lost || !(await ready)) return { kind: "internal" };
    const mine: Tab = { wake: () => {}, loads: 0, documents: 0, poisoned: false };
    tab = mine;
    // Waits until the tab reports what `done` looks for, or the time is up.
    const until = async (done: () => boolean, ms: number) => {
      const end = Date.now() + ms;
      while (!done() && Date.now() < end) await Promise.race([new Promise<void>((woke) => { mine.wake = woke; }), sleep(Math.max(1, end - Date.now()))]);
      return done();
    };
    try {
      const created = await send("Target.createTarget", { url: "about:blank" });
      if (typeof created?.targetId !== "string") return { kind: "internal" };
      mine.targetId = created.targetId;
      const deadline = Date.now() + callMs;
      while (!sessions.has(created.targetId) && Date.now() < deadline) {
        await Promise.race([new Promise<void>((seen) => { announced = seen; }), sleep(Math.max(1, deadline - Date.now()))]);
      }
      mine.sessionId = sessions.get(created.targetId);
      // Only a tab whose requests are filtered is ever navigated.
      if (!mine.sessionId || !(await send("Network.enable", {}, mine.sessionId)) || !(await send("Page.enable", {}, mine.sessionId))) return { kind: "internal" };
      const navigation = await send("Page.navigate", { url }, mine.sessionId);
      if (!navigation) return { kind: "internal" };
      const error = String(navigation.errorText ?? "");
      if (/ERR_(PROXY|TUNNEL)_CONNECTION_FAILED|ERR_PROXY_/.test(error)) return { kind: "tunnel_down" };
      if (/ERR_BLOCKED_BY_CLIENT/.test(error)) return { kind: mine.poisoned ? "internal" : "off_list" };
      if (error) return { kind: "internal" };
      const started = Date.now();
      if (!(await until(() => mine.loads > 0, loadMs))) {
        await send("Page.stopLoading", {}, mine.sessionId);
        return { kind: "timeout" };
      }
      // A 403 may be the site's own browser check, which reloads into the real page. Give it one
      // bounded chance, inside the same deadline; a 403 that stays is the site's refusal.
      if (mine.document?.status === 403) {
        const { documents, loads } = mine;
        const left = () => Math.max(0, loadMs - (Date.now() - started));
        if (await until(() => mine.documents > documents, Math.min(checkMs, left()))) await until(() => mine.loads > loads, left());
      }
      const document = mine.document;
      // Fail closed: a page counts only when its document provably came through a home proxy port.
      if (!document || document.remoteIPAddress !== "127.0.0.1" || !options.proxyPorts().includes(document.remotePort)) return { kind: "tunnel_down" };
      if (document.status === 403 || document.status === 429) return { kind: "blocked_by_site" };
      for (let i = 0; i < Math.min(scrolls, LIMITS.scrolls); i++) {
        await sleep(settleMs);
        await send("Runtime.evaluate", { expression: SCRIPTS.scroll, returnByValue: true }, mine.sessionId);
      }
      await sleep(settleMs);
      const result = await send("Runtime.evaluate", { expression: SCRIPTS[read], returnByValue: true }, mine.sessionId);
      const value = result?.result?.value;
      if (mine.poisoned || typeof value !== "object" || value === null) return { kind: "internal" };
      // What was read must be a page on the list: not Chrome's own error page, and not where a script moved the tab.
      let here = false;
      try { here = typeof value.href === "string" && /^https:/i.test(value.href) && options.allowed(value.href); } catch {}
      if (!here) return { kind: "off_list" };
      return { kind: "ok", value };
    } finally {
      if (mine.targetId) { await send("Target.closeTarget", { targetId: mine.targetId }); sessions.delete(mine.targetId); }
      tab = undefined;
    }
  }

  return { visit, get lost() { return lost; } };
}

export type ResearchBrowser = Pick<ReturnType<typeof openResearchBrowser>, "visit">;
