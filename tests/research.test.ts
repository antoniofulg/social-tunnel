import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import { statSync } from "node:fs";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { renderDomainPolicy } from "../src/domain-policy";
import { CDP_METHODS, openResearchBrowser, SCRIPTS } from "../server/research-browser";
import { allowedUrl, EXIT_CODE, LIMITS, parseServedPolicy, type Outcome } from "../server/research-core";
import { createResearchService, signedText } from "../server/research-service";
import { callService, chromeLaunch, readReplyKey, researchCli, researchRuntime, resetProfile } from "../server/research";
import { serveResearchMcp } from "../server/research-mcp";
import { tmp } from "./helpers";

const LINUX = join(import.meta.dir, "../server/linux");
const ROUTES = ["facebook.com", "instagram.com", "fbcdn.net"];
const POLICY = renderDomainPolicy(8888, { epoch: 1, revision: 4, routes: ROUTES, ports: [8888, 8889] });

type Json = Record<string, any>;
interface Scene {
  // What the main document reports. `remote` defaults to the first proxy port.
  status?: number; remote?: [string, number] | null; navigateError?: string; hang?: boolean;
  // Requests the page makes after its document, optionally from a worker target.
  requests?: { url: string; worker?: boolean }[];
  value?: Json;
  workerFilterFails?: boolean;
  // The first document is a 403 check page that reloads itself into this status and origin.
  reload?: { status: number; remote?: [string, number] };
  childAttachFails?: boolean;
}

// A Chrome that speaks the CDP pipe and plays one scripted page per navigation.
function fakeChrome(scene: () => Scene = () => ({})) {
  const input = new PassThrough();   // the service writes commands here
  const output = new PassThrough();  // and reads replies and events here
  const sent: { method: string; params: Json; sessionId?: string }[] = [];
  const verdicts: { url: string; session: string; allowed: boolean }[] = [];
  const waiting = new Map<string, (allowed: boolean) => void>();
  const emit = (message: Json) => output.write(JSON.stringify(message) + "\0");
  let targets = 0;
  let requests = 0;
  let current = "";
  const paused = (url: string, sessionId: string) => new Promise<boolean>((resolve) => {
    const requestId = `R${++requests}`;
    waiting.set(requestId, (allowed) => { verdicts.push({ url, session: sessionId, allowed }); resolve(allowed); });
    emit({ method: "Fetch.requestPaused", sessionId, params: { requestId, request: { url } } });
  });
  async function navigate(id: number, url: string, sessionId: string, targetId: string) {
    const s = scene();
    current = url;
    if (s.navigateError) return emit({ id, sessionId, result: { frameId: targetId, errorText: s.navigateError } });
    if (!(await paused(url, sessionId))) return emit({ id, sessionId, result: { frameId: targetId, errorText: "net::ERR_BLOCKED_BY_CLIENT" } });
    emit({ id, sessionId, result: { frameId: targetId, loaderId: "L1" } });
    const remote = s.remote === undefined ? ["127.0.0.1", 8888] : s.remote;
    if (remote) emit({ method: "Network.responseReceived", sessionId, params: { type: "Document", frameId: targetId,
      response: { url, status: s.status ?? 200, remoteIPAddress: remote[0], remotePort: remote[1], headers: { "set-cookie": "sid=COOKIE-MARK" } } } });
    for (const request of s.requests ?? []) {
      let session = sessionId;
      if (request.worker) {
        session = `W${requests}`;
        emit({ method: "Target.attachedToTarget", sessionId, params: { sessionId: session, targetInfo: { targetId: `worker-${requests}`, type: "service_worker" } } });
        await new Promise((r) => setTimeout(r, 5));
      }
      await paused(request.url, session);
    }
    if (!s.hang) emit({ method: "Page.loadEventFired", sessionId, params: {} });
    if (s.reload) setTimeout(() => {
      const [ip, port] = s.reload!.remote ?? ["127.0.0.1", 8888];
      emit({ method: "Network.responseReceived", sessionId, params: { type: "Document", frameId: targetId, response: { url, status: s.reload!.status, remoteIPAddress: ip, remotePort: port } } });
      setTimeout(() => emit({ method: "Page.loadEventFired", sessionId, params: {} }), 5);
    }, 10);
  }
  let buffer = "";
  input.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let end = buffer.indexOf("\0"); end >= 0; end = buffer.indexOf("\0")) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const { id, method, params, sessionId } = message;
      sent.push({ method, params, sessionId });
      const reply = (result: Json = {}) => emit({ id, ...(sessionId && { sessionId }), result });
      if (method === "Target.createTarget") {
        const targetId = `T${++targets}`;
        reply({ targetId });
        emit({ method: "Target.attachedToTarget", params: { sessionId: `S${targets}`, targetInfo: { targetId, type: "page" } } });
      } else if (method === "Page.navigate") void navigate(id, params.url, sessionId, `T${sessionId.slice(1)}`);
      else if (method === "Fetch.continueRequest" || method === "Fetch.failRequest") { waiting.get(params.requestId)?.(method === "Fetch.continueRequest"); reply(); }
      else if (method === "Fetch.enable" && sessionId?.startsWith("W") && scene().workerFilterFails) emit({ id, sessionId, error: { message: "no Fetch here" } });
      else if (method === "Target.setAutoAttach" && sessionId && scene().childAttachFails) emit({ id, sessionId, error: { message: "no auto-attach here" } });
      else if (method === "Runtime.evaluate") reply({ result: { value: params.expression === SCRIPTS.scroll ? true : { href: current, ...(scene().value ?? { title: "T", text: "hello", path: new URL(current).pathname, password: false }) } } });
      else reply();
    }
  });
  return { input, output, sent, verdicts, navigations: () => sent.filter((m) => m.method === "Page.navigate").map((m) => m.params.url as string) };
}

function rig(scene: () => Scene = () => ({}), options: { policy?: () => string | null; allowed?: (url: string) => boolean; loadMs?: number } = {}) {
  const chrome = fakeChrome(scene);
  const clock = { now: 1_800_000_000_000 };
  const logs: string[] = [];
  const policyText = options.policy ?? (() => POLICY);
  const policy = () => { const text = policyText(); return text === null ? null : parseServedPolicy(text); };
  const browser = openResearchBrowser({ input: chrome.input, output: chrome.output, loadMs: options.loadMs ?? 500, settleMs: 0, callMs: 500, checkMs: 60,
    allowed: options.allowed ?? ((url) => allowedUrl(url, policy()?.routes ?? [], true)), proxyPorts: () => policy()?.ports ?? [] });
  const up = new Set([8888]);
  const service = createResearchService({ browser, policy, listening: async (port) => up.has(port), now: () => clock.now, log: (line) => logs.push(line) });
  // Enough time between calls for the pause the limiter asks for.
  const later = () => { clock.now += LIMITS.spacingMs; };
  return { chrome, service, clock, logs, up, later };
}

test("[RT15] page_text returns bounded text from offset, flagged untrusted", async () => {
  const body = "0123456789".repeat(1000);
  const r = rig(() => ({ value: { title: "Profile", text: body, path: "/p", password: false } }));
  const first = await r.service.pageText({ url: "https://www.instagram.com/p?x=1" });
  expect(first).toMatchObject({ outcome: "ok", untrusted: true, title: "Profile", truncated: true, next_offset: 6000, url: "https://www.instagram.com/p" });
  expect(first.text).toBe(body.slice(0, 6000));
  r.later();
  const tail = await r.service.pageText({ url: "https://www.instagram.com/p", max_chars: 20000, offset: 9990 });
  expect(tail).toMatchObject({ outcome: "ok", text: body.slice(9990), truncated: false, next_offset: null });
  r.later();
  expect(await r.service.pageText({ url: "https://www.instagram.com/p", max_chars: 5, offset: 3 })).toMatchObject({ text: "34567", truncated: true, next_offset: 8 });
});

test("[RT16] every returned string is free of control, bidi and tag characters", async () => {
  const dirty = "a\u0000b\u0007c\u001b[31md\u007fe\u0085f\u202Eg\u2066h\u2069i\u200Fj\u{E0041}\u{E007F}k\u2028x\uFE0F\u3164\u2800\u034F\u206A\uFFF9\u{E0101}\uE000\u200B\u2060\u00AD\nl\r\n\tm";
  const forbidden = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u2028\u2029\u034F\u2800\u3164\uFE00-\uFE0F\uE000-\uF8FF\uFFF9-\uFFFB]|[\u{E0100}-\u{E01EF}]|[\u{E0000}-\u{E007F}]/u;
  let value: Json = { title: dirty, text: dirty, path: "/p", password: false };
  const r = rig(() => ({ value }));
  const page = await r.service.pageText({ url: "https://www.instagram.com/p" });
  expect(page.outcome).toBe("ok");
  for (const field of [page.title, page.text]) expect(forbidden.test(field as string)).toBe(false);
  expect(page.text).toBe("abc[31mdefghijk | x | l | m");
  r.later();
  value = { ads: [{ id: "1234567890", page_name: dirty, started: dirty, platforms: [dirty], text: dirty, link_domain: dirty }], total: dirty, path: "/ads/library/", password: false };
  const ads = await r.service.adLibrarySearch({ query: "tenis", country: "BR" });
  expect(ads.outcome).toBe("ok");
  expect(forbidden.test(JSON.stringify(ads))).toBe(false);
  expect(JSON.stringify(ads)).not.toContain("\\u");
});

test("[RT17] page_text refuses malformed input without a request", async () => {
  const r = rig();
  const url = "https://www.instagram.com/p";
  for (const body of [{}, { url: 5 }, { url, max_chars: 0 }, { url, max_chars: 20001 }, { url, max_chars: 1.5 }, { url, max_chars: "9" }, { url, offset: -1 }, { url, extra: true }]) {
    expect([body, (await r.service.pageText(body as Json)).outcome]).toEqual([body, "invalid_input"]);
  }
  expect(r.chrome.sent.filter((m) => m.method !== "Target.setAutoAttach")).toEqual([]);
  expect((await r.service.pageText({ url, max_chars: 20000 })).outcome).toBe("ok");
});

test("[RT18] page_text refuses every URL off the allowlist without a single request", async () => {
  const r = rig();
  for (const url of ["http://www.instagram.com/", "https://www.instagram.com:8443/", "https://www.instagram.com:443/", "https://user:pw@www.instagram.com/",
    "https://instagram.com@evil.example/", "https://127.0.0.1/", "https://2130706433/", "https://0x7f.1/", "https://[::1]/", "https://localhost/",
    "https://evilinstagram.com/", "https://instagram.com.evil.example/", "https://example.org/", "ftp://instagram.com/", "file:///etc/passwd",
    "data:text/html,hi", "about:blank", "javascript:alert(1)", "instagram.com", "", "https://"]) {
    expect([url, (await r.service.pageText({ url })).outcome]).toEqual([url, "not_allowlisted"]);
  }
  expect(r.chrome.sent.filter((m) => m.method !== "Target.setAutoAttach")).toEqual([]);
  // Refused calls did not use the budget.
  expect((await r.service.status({})).budget_remaining).toBe(LIMITS.perHour);
});

test("[RT19] the request filter fails every non-https, non-443, literal or off-list request in pages and workers", async () => {
  const bad = ["http://www.instagram.com/x", "ws://www.instagram.com/s", "wss://www.instagram.com/s", "ftp://www.instagram.com/f", "file:///etc/passwd",
    "chrome://settings/", "https://www.instagram.com:8443/x", "https://127.0.0.1/x", "http://127.0.0.1:8080/admin", "https://[::1]/x", "https://localhost/x",
    "http://localhost:3000/x", "https://evil.example/x", "https://evilinstagram.com/x"];
  const good = ["https://static.fbcdn.net/a.js", "https://www.facebook.com/x", "data:text/plain,hi", "blob:https://www.instagram.com/1-2", "about:blank"];
  const requests = [...bad, ...good].flatMap((url) => [{ url }, { url, worker: true }]);
  const r = rig(() => ({ requests }));
  expect((await r.service.pageText({ url: "https://www.instagram.com/p" })).outcome).toBe("ok");
  const verdict = (url: string, worker: boolean) => r.chrome.verdicts.filter((v) => v.url === url && v.session.startsWith(worker ? "W" : "S")).map((v) => v.allowed);
  for (const url of bad) expect([url, verdict(url, false), verdict(url, true)]).toEqual([url, [false], [false]]);
  for (const url of good) expect([url, verdict(url, false), verdict(url, true)]).toEqual([url, [true], [true]]);
  // A worker that cannot be filtered is closed instead of running unfiltered.
  const strict = rig(() => ({ requests: [{ url: "https://static.fbcdn.net/a.js", worker: true }], workerFilterFails: true }));
  void strict.service.pageText({ url: "https://www.instagram.com/p" });
  await new Promise((done) => setTimeout(done, 100));
  expect(strict.chrome.sent.some((m) => m.method === "Target.closeTarget" && String(m.params.targetId).startsWith("worker-"))).toBe(true);
  expect(strict.chrome.sent.some((m) => m.method === "Runtime.runIfWaitingForDebugger" && m.sessionId?.startsWith("W"))).toBe(false);
});

test("[RT19] the running service binds the filter to the served policy and reads only a listed page", async () => {
  const root = tmp();
  const policyFile = join(tmp(), "social-tunnel.json");
  writeFileSync(policyFile, POLICY);
  let scene: Scene = { requests: [{ url: "https://evil.example/x.js" }, { url: "http://127.0.0.1:3000/admin" }, { url: "https://static.fbcdn.net/a.js" }] };
  const chrome = fakeChrome(() => scene);
  const runtime = researchRuntime({ root, policyFile, launch: () => ({ input: chrome.input, output: chrome.output, kill() {} }), log() {}, onLost() {} });
  expect((await runtime.service.pageText({ url: "https://www.instagram.com/p" })).outcome).toBe("ok");
  expect(chrome.verdicts.map((v) => [v.url, v.allowed])).toEqual([["https://www.instagram.com/p", true], ["https://evil.example/x.js", false],
    ["http://127.0.0.1:3000/admin", false], ["https://static.fbcdn.net/a.js", true]]);
  // The list is read again for every request: once the policy is gone, nothing passes.
  writeFileSync(policyFile, "{}");
  expect(await runtime.service.pageText({ url: "https://www.instagram.com/p" })).toEqual({ outcome: "tunnel_down" });
  runtime.stop();

  // A tab that ended on Chrome's error page, or anywhere off the list, is not returned as content.
  for (const href of ["chrome-error://chromewebdata/", "https://evil.example/p", "http://www.instagram.com/p", "about:blank", undefined]) {
    const r = rig(() => ({ value: { href, title: "T", text: "This site can't be reached", path: "/p", password: false } }));
    expect([href, await r.service.pageText({ url: "https://www.instagram.com/p" })]).toEqual([href, { outcome: "not_allowlisted" }]);
  }
  // A page target whose own children cannot be caught is closed, never navigated.
  const strict = rig(() => ({ childAttachFails: true }));
  expect(await strict.service.pageText({ url: "https://www.instagram.com/p" })).toEqual({ outcome: "internal" });
  expect(strict.chrome.navigations()).toEqual([]);
});

test("[RT23] the running service empties the profile when it starts and when it stops", () => {
  const root = tmp();
  mkdirSync(join(root, "profile", "Default"), { recursive: true });
  writeFileSync(join(root, "profile", "Default", "Cookies"), "sid=COOKIE-MARK");
  const chrome = fakeChrome();
  let seen: string[] | null = null;
  let killed = false;
  const runtime = researchRuntime({ root, policyFile: join(root, "none"), log() {}, onLost() {},
    launch: (spec) => { seen = readdirSync(root); expect(spec.args).toContain(`--user-data-dir=${join(root, "profile")}`); return { input: chrome.input, output: chrome.output, kill() { killed = true; } }; } });
  // Emptied before the browser is launched.
  expect(seen as string[] | null).toEqual([]);
  writeFileSync(join(root, "left-by-this-run"), "sid=COOKIE-MARK");
  runtime.stop();
  expect([killed, readdirSync(root)]).toEqual([true, []]);
});

test("[RT20] a failing request filter fails closed", async () => {
  const r = rig(() => ({ requests: [{ url: "https://static.fbcdn.net/a.js" }] }), { allowed: (url) => { if (url.includes("fbcdn")) throw new Error("filter broke"); return true; } });
  const reply = await r.service.pageText({ url: "https://www.instagram.com/p" });
  expect(reply).toEqual({ outcome: "internal" });
  expect(r.chrome.verdicts.find((v) => v.url.includes("fbcdn"))?.allowed).toBe(false);
  // A filter that fails on the document itself: no page text either.
  const broken = rig(() => ({}), { allowed: () => { throw new Error("filter broke"); } });
  expect(await broken.service.pageText({ url: "https://www.instagram.com/p" })).toEqual({ outcome: "internal" });
});

test("[RT21] a page that did not come through a proxy port answers tunnel_down", async () => {
  for (const remote of [["157.240.0.1", 443], ["127.0.0.1", 443], ["127.0.0.1", 8890], ["::1", 8888], null] as const) {
    const r = rig(() => ({ remote: remote as any }));
    expect([remote, await r.service.pageText({ url: "https://www.instagram.com/p" })]).toEqual([remote, { outcome: "tunnel_down" }]);
  }
  const second = rig(() => ({ remote: ["127.0.0.1", 8889] }));
  expect((await second.service.pageText({ url: "https://www.instagram.com/p" })).outcome).toBe("ok");
});

test("[RT22] the research unit allows only loopback, holds no privilege and requires the uid guard", () => {
  const unit = readFileSync(join(LINUX, "social-tunnel-research.service"), "utf8").split("\n");
  for (const line of ["IPAddressDeny=any", "IPAddressAllow=localhost", "User=st_research", "NoNewPrivileges=yes", "CapabilityBoundingSet=", "AmbientCapabilities=",
    "Requires=social-tunnel-research-guard.service", "TemporaryFileSystem=/var/lib/st-research:size=256m,mode=1777,nodev,nosuid", "ProtectSystem=strict"]) {
    expect([line, unit.includes(line)]).toEqual([line, true]);
  }
  expect(unit.filter((l) => l.startsWith("IPAddressAllow=") || l.startsWith("CapabilityBoundingSet=") || l.startsWith("User="))).toHaveLength(3);
  expect(unit.some((l) => /^(User=root|PrivateNetwork=|IPAddressAllow=any)/.test(l))).toBe(false);

  const guard = (env: Record<string, string>, uid = "20123") => {
    const dir = tmp();
    writeFileSync(join(dir, "nft"), `#!/bin/bash\n[[ $1 == -f ]] && cat > "${dir}/rules"\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(dir, "id"), `#!/bin/bash\necho "${uid}"\n`, { mode: 0o755 });
    const out = Bun.spawnSync(["bash", join(LINUX, "st-research-guard"), "start"], { env: { ST_GUARD_PATH: `${dir}:/usr/bin:/bin`, ...env } });
    return { code: out.exitCode, rules: existsSync(join(dir, "rules")) ? readFileSync(join(dir, "rules"), "utf8") : null };
  };
  const ok = guard({ ST_PROXY_PORT: "8888 8889" });
  expect(ok.code).toBe(0);
  const rules = ok.rules!.split("\n").map((l) => l.trim());
  // Replies on connections made to the service pass; new connections only to the proxy ports; the rest is rejected.
  const order = ["meta skuid 20123 ct state established,related accept", 'meta skuid 20123 oifname "lo" ip daddr 127.0.0.1 tcp dport { 8888,8889 } accept', "meta skuid 20123 counter reject"];
  expect(order.map((rule) => rules.indexOf(rule)).every((at, i, all) => at >= 0 && (i === 0 || at > all[i - 1]!))).toBe(true);
  expect(rules.filter((l) => l.startsWith("meta ") && l.includes("accept"))).toHaveLength(2);
  expect(ok.rules).toContain("table inet st_research");
  for (const [env, uid] of [[{ ST_PROXY_PORT: "8888; flush ruleset" }, "20123"], [{ ST_PROXY_PORT: "" }, "20123"], [{ ST_PROXY_PORT: "1 2 3 4 5" }, "20123"],
    [{ ST_PROXY_PORT: "70000" }, "20123"], [{ ST_PROXY_PORT: "8888" }, "0"], [{ ST_PROXY_PORT: "8888" }, "x"], [{ ST_PROXY_PORT: "8888" }, "20123 } accept"],
    [{ ST_PROXY_PORT: "8888", ST_RESEARCH_USER: "root" }, "20123"], [{ ST_PROXY_PORT: "8888", ST_RESEARCH_USER: "a;b" }, "20123"]] as const) {
    const bad = guard(env, uid);
    expect([env, uid, bad.code !== 0, bad.rules]).toEqual([env, uid, true, null]);
  }
});

test("[RT23] Chrome is the policy-governed binary, sandboxed, with a profile deleted at start and stop", () => {
  const root = tmp();
  const launch = chromeLaunch(root);
  expect(launch.file).toBe("/opt/google/chrome/chrome");
  expect(launch.args.some((a) => /^--(no-sandbox|proxy|disable-web-security|remote-debugging-port|remote-debugging-address|ignore-certificate)/.test(a))).toBe(false);
  expect(launch.args).toContain("--remote-debugging-pipe");
  expect(launch.args).toContain("--disk-cache-size=33554432");
  expect(launch.args).toContain(`--user-data-dir=${join(root, "profile")}`);
  expect(launch.options.stdio.slice(0, 3)).toEqual(["ignore", "ignore", "ignore"]);
  expect(Object.keys(launch.options.env).sort()).toEqual(["HOME", "PATH", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]);
  // The unit mounts the profile's parent as a capped memory file system.
  expect(readFileSync(join(LINUX, "social-tunnel-research.service"), "utf8")).toContain("TemporaryFileSystem=/var/lib/st-research:size=256m");
  expect(root.startsWith("/var/lib/st-research") || chromeLaunch().args.includes("--user-data-dir=/var/lib/st-research/profile")).toBe(true);
  // Whatever a run left behind, cookies included, is gone at the next start and at stop.
  mkdirSync(join(root, "profile", "Default", "Network"), { recursive: true });
  writeFileSync(join(root, "profile", "Default", "Network", "Cookies"), "sid=COOKIE-MARK");
  writeFileSync(join(root, ".cache-entry"), "x");
  resetProfile(root);
  expect(readdirSync(root)).toEqual([]);
});

test("[RT24] a refused or erroring proxy answers tunnel_down", async () => {
  for (const navigateError of ["net::ERR_PROXY_CONNECTION_FAILED", "net::ERR_TUNNEL_CONNECTION_FAILED"]) {
    const r = rig(() => ({ navigateError }));
    expect([navigateError, await r.service.pageText({ url: "https://www.instagram.com/p" })]).toEqual([navigateError, { outcome: "tunnel_down" }]);
    r.later();
    expect([navigateError, await r.service.adLibrarySearch({ query: "tenis", country: "BR" })]).toEqual([navigateError, { outcome: "tunnel_down" }]);
  }
  // Another network error is not mistaken for a working page.
  const other = rig(() => ({ navigateError: "net::ERR_CERT_AUTHORITY_INVALID" }));
  expect(await other.service.pageText({ url: "https://www.instagram.com/p" })).toEqual({ outcome: "internal" });
});

test("[RT25] an unreadable allowlist answers tunnel_down and navigates nothing", async () => {
  const tampered = POLICY.replace("ProxyPacMandatory", "ProxyPacOptional");
  // The same policy with its PAC rewritten: every route sent DIRECT, and one more route slipped in.
  const rewrite = (edit: (pac: string) => string) => {
    const prefix = "data:application/x-ns-proxy-autoconfig;base64,";
    const settings = JSON.parse(POLICY).ProxySettings;
    const pac = edit(Buffer.from(settings.ProxyPacUrl.slice(prefix.length), "base64").toString());
    return JSON.stringify({ ProxySettings: { ...settings, ProxyPacUrl: prefix + Buffer.from(pac).toString("base64") } }) + "\n";
  };
  const direct = rewrite((pac) => pac.replaceAll("PROXY 127.0.0.1:8888; PROXY 127.0.0.1:8889", "DIRECT"));
  const widened = rewrite((pac) => pac.replace("  for (var i", '  routes.push("example.org");\n  for (var i'));
  expect(direct).not.toBe(POLICY);
  expect(rewrite((pac) => pac)).toBe(POLICY);
  for (const text of [null, "", "{}", "not json", tampered, direct, widened, JSON.stringify({ ProxySettings: { ProxyMode: "direct" } })]) {
    const r = rig(() => ({}), { policy: () => text });
    expect([text, await r.service.pageText({ url: "https://www.instagram.com/p" })]).toEqual([text, { outcome: "tunnel_down" }]);
    expect([text, await r.service.adLibrarySearch({ query: "tenis", country: "BR" })]).toEqual([text, { outcome: "tunnel_down" }]);
    expect([text, await r.service.status({})]).toMatchObject([text, { outcome: "tunnel_down", tunnel: "down" }]);
    expect(r.chrome.navigations()).toEqual([]);
  }
  expect(parseServedPolicy(POLICY)).toEqual({ routes: ROUTES, ports: [8888, 8889] });
  expect(parseServedPolicy(renderDomainPolicy(8888, { epoch: 2, revision: 9, routes: ROUTES }))).toEqual({ routes: ROUTES, ports: [8888] });
});

test("[RT26] one navigation at a time, 10 seconds apart, 30 per hour, else rate_limited with retry_after_s", async () => {
  const url = "https://www.instagram.com/p";
  const r = rig();
  const first = r.service.pageText({ url });
  const during = await r.service.pageText({ url });
  expect(during.outcome).toBe("rate_limited");
  expect(during.retry_after_s).toBeGreaterThan(0);
  expect((await first).outcome).toBe("ok");
  r.clock.now += 9_000;
  expect(await r.service.pageText({ url })).toEqual({ outcome: "rate_limited", retry_after_s: 1 });
  // Refused calls use no budget and start no pause.
  expect((await r.service.pageText({ url: "https://example.org/" })).outcome).toBe("not_allowlisted");
  expect((await r.service.pageText({ url, max_chars: 0 })).outcome).toBe("invalid_input");
  r.clock.now += 1_000;
  for (let n = 2; n <= 30; n++) {
    expect([n, (await r.service.pageText({ url })).outcome]).toEqual([n, "ok"]);
    r.later();
  }
  expect((await r.service.status({})).budget_remaining).toBe(0);
  const over = await r.service.adLibrarySearch({ query: "tenis", country: "BR" });
  expect(over.outcome).toBe("rate_limited");
  expect(over.retry_after_s).toBeGreaterThan(3600 - 31 * 10 - 5);
  expect(r.chrome.navigations()).toHaveLength(30);
  // An hour after the first start one slot is free again.
  r.clock.now = 1_800_000_000_000 + LIMITS.hourMs;
  expect((await r.service.pageText({ url })).outcome).toBe("ok");
});

test("[RT27] a slow page answers timeout and a call scrolls at most 5 times over at most 200000 characters", async () => {
  const slow = rig(() => ({ hang: true }), { loadMs: 60 });
  const started = Date.now();
  expect(await slow.service.pageText({ url: "https://www.instagram.com/p" })).toEqual({ outcome: "timeout" });
  expect(Date.now() - started).toBeLessThan(450);
  expect(slow.chrome.sent.some((m) => m.method === "Page.stopLoading")).toBe(true);
  expect(slow.chrome.sent.some((m) => m.method === "Runtime.evaluate")).toBe(false);
  expect(LIMITS.loadMs).toBe(30_000);

  const ad = (n: number) => ({ id: String(1_000_000_000 + n), page_name: "P", started: "Dec 1, 2026", platforms: [], text: "t", link_domain: "x.example" });
  const many = rig(() => ({ value: { ads: Array.from({ length: 40 }, (_, n) => ad(n)), total: "760", path: "/ads/library/", password: false } }));
  expect((await many.service.adLibrarySearch({ query: "tenis", country: "BR", limit: 30 })).ads).toHaveLength(30);
  expect(many.chrome.sent.filter((m) => m.params.expression === SCRIPTS.scroll)).toHaveLength(5);

  const huge = rig(() => ({ value: { title: "T", text: "x".repeat(300_000), path: "/p", password: false } }));
  const page = await huge.service.pageText({ url: "https://www.instagram.com/p", max_chars: 20000, offset: 190_000 });
  expect(page.text).toHaveLength(10_000);
  expect(page.truncated).toBe(false);
  expect(SCRIPTS.page).toContain(".slice(0, 200000)");
});

test("[RT28] a 403 or 429 document answers blocked_by_site with no page text", async () => {
  for (const status of [403, 429]) {
    const r = rig(() => ({ status, value: { title: "T", text: "SECRET-BODY", path: "/p", password: false } }));
    expect([status, await r.service.pageText({ url: "https://www.instagram.com/p" })]).toEqual([status, { outcome: "blocked_by_site" }]);
    r.later();
    expect([status, await r.service.adLibrarySearch({ query: "tenis", country: "BR" })]).toEqual([status, { outcome: "blocked_by_site" }]);
  }
  expect((await rig(() => ({ status: 404 })).service.pageText({ url: "https://www.instagram.com/p" })).outcome).toBe("ok");
});

test("[RT28] a 403 check page that reloads is judged by the document it reloads into", async () => {
  const url = "https://www.instagram.com/p";
  expect((await rig(() => ({ status: 403, reload: { status: 200 } })).service.pageText({ url })).outcome).toBe("ok");
  expect(await rig(() => ({ status: 403, reload: { status: 403 } })).service.pageText({ url })).toEqual({ outcome: "blocked_by_site" });
  expect(await rig(() => ({ status: 403, reload: { status: 429 } })).service.pageText({ url })).toEqual({ outcome: "blocked_by_site" });
  // The reloaded document must have come through a proxy port too.
  expect(await rig(() => ({ status: 403, reload: { status: 200, remote: ["157.240.0.1", 443] } })).service.pageText({ url })).toEqual({ outcome: "tunnel_down" });
  // A 429 is a refusal at once: no wait for a reload.
  expect(await rig(() => ({ status: 429, reload: { status: 200 } })).service.pageText({ url })).toEqual({ outcome: "blocked_by_site" });
});

// One raw HTTP exchange, so the test controls every header.
function raw(port: number, head: string, body = ""): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let data = "";
    socket.on("connect", () => socket.write(head.replaceAll("\n", "\r\n") + "\r\n\r\n" + body));
    socket.on("data", (chunk) => { data += chunk.toString(); });
    socket.on("error", reject);
    socket.on("close", () => resolve({ status: Number(data.slice(9, 12)), body: data.slice(data.indexOf("\r\n\r\n") + 4) }));
  });
}
const post = (port: number, path: string, body: string, extra = "", host = `127.0.0.1:${port}`) =>
  raw(port, `POST ${path} HTTP/1.1\nHost: ${host}\nContent-Type: application/json\nContent-Length: ${Buffer.byteLength(body)}\nConnection: close${extra}`, body);

test("[RT29] the service offers three POST verbs and sends the browser no input or caller script", async () => {
  const r = rig(() => ({ requests: [{ url: "https://static.fbcdn.net/a.js", worker: true }] }));
  const listener = await r.service.listen(0);
  try {
    for (const path of ["/", "/page_text/", "/page_text?x=1", "/evaluate", "/click", "/type", "/cookies", "/navigate", "/json/version", "/mcp"]) {
      expect([path, (await post(listener.port, path, "{}")).status]).toEqual([path, 404]);
    }
    expect(JSON.parse((await post(listener.port, "/status", "{}")).body)).toMatchObject({ outcome: "ok", tunnel: "up" });
    expect(JSON.parse((await post(listener.port, "/page_text", JSON.stringify({ url: "https://www.instagram.com/p" }))).body).outcome).toBe("ok");
    r.later();
    expect(JSON.parse((await post(listener.port, "/ad_library_search", JSON.stringify({ query: "tenis", country: "BR" }))).body).outcome).toBe("extract_failed");
  } finally { await listener.close(); }
  const methods = [...new Set(r.chrome.sent.map((m) => m.method))];
  expect(methods.length).toBeGreaterThan(8);
  for (const method of methods) expect([method, CDP_METHODS.has(method)]).toEqual([method, true]);
  for (const method of CDP_METHODS) {
    expect([method, /^(Input\.|DOM\.|Storage\.|Emulation\.|Browser\.|IO\.|Page\.(addScript|setDocumentContent|printToPDF|captureScreenshot)|Network\.(getCookies|setCookie|getAllCookies|getResponseBody)|Runtime\.(callFunctionOn|compileScript|addBinding))/.test(method)]).toEqual([method, false]);
  }
  // The only script text ever sent is one of the three fixed read scripts.
  const scripts = r.chrome.sent.filter((m) => m.method === "Runtime.evaluate").map((m) => m.params.expression);
  expect(scripts.length).toBeGreaterThan(1);
  for (const script of scripts) expect(Object.values(SCRIPTS)).toContain(script);
  for (const script of Object.values(SCRIPTS)) expect(/\.click\(|\.submit\(|\.value\s*=|dispatchEvent|document\.cookie|localStorage|fetch\(|XMLHttpRequest/.test(script)).toBe(false);
});

test("[RT30] the listener is loopback only and refuses browser-borne, non-POST, non-JSON and oversized requests", async () => {
  const r = rig();
  const listener = await r.service.listen(0);
  const { port } = listener;
  try {
    expect(listener.address).toBe("127.0.0.1");
    const ok = await post(port, "/status", "{}");
    expect([ok.status, JSON.parse(ok.body).outcome]).toEqual([200, "ok"]);
    for (const extra of ["\nOrigin: https://www.instagram.com", "\nOrigin: null", "\nSec-Fetch-Site: cross-site", "\nSec-Fetch-Site: same-origin", "\nSec-Fetch-Mode: no-cors"]) {
      expect([extra, (await post(port, "/status", "{}", extra)).status]).toEqual([extra, 403]);
    }
    for (const host of ["localhost:" + port, "evil.example", "127.0.0.1", `127.0.0.1:${port + 1}`, `[::1]:${port}`]) {
      expect([host, (await post(port, "/status", "{}", "", host)).status]).toEqual([host, 403]);
    }
    for (const method of ["GET", "PUT", "DELETE", "OPTIONS"]) {
      expect([method, (await raw(port, `${method} /status HTTP/1.1\nHost: 127.0.0.1:${port}\nConnection: close`)).status]).toEqual([method, 405]);
    }
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "application/jsonx"]) {
      expect([type, (await raw(port, `POST /status HTTP/1.1\nHost: 127.0.0.1:${port}\nContent-Type: ${type}\nContent-Length: 2\nConnection: close`, "{}")).status]).toEqual([type, 415]);
    }
    expect((await raw(port, `POST /status HTTP/1.1\nHost: 127.0.0.1:${port}\nContent-Length: 2\nConnection: close`, "{}")).status).toBe(415);
    const url = "https://www.instagram.com/p";
    const padded = (bytes: number) => { const base = JSON.stringify({ url, pad: "" }); return JSON.stringify({ url, pad: "x".repeat(bytes - base.length) }); };
    expect(Buffer.byteLength(padded(4097))).toBe(4097);
    expect((await post(port, "/page_text", padded(4097))).status).toBe(413);
    // 4096 bytes are read (and then refused for the unknown field, not for size).
    const edge = await post(port, "/page_text", padded(4096));
    expect([edge.status, JSON.parse(edge.body)]).toEqual([200, { outcome: "invalid_input" }]);
    for (const body of ["[]", "null", "5", "{", '"x"']) expect([body, JSON.parse((await post(port, "/page_text", body)).body)]).toEqual([body, { outcome: "invalid_input" }]);
    expect(r.chrome.navigations()).toEqual([]);
  } finally { await listener.close(); }
});

test("[RT30] a reply counts only when the running service signed it", async () => {
  const dir = tmp();
  const keyFile = join(dir, "reply.pub");
  const policyFile = join(dir, "social-tunnel.json");
  writeFileSync(policyFile, POLICY);
  const chrome = fakeChrome();
  // The unit runs with a private umask; the public key must be readable by the callers all the same.
  const umask = process.umask(0o077);
  let runtime: ReturnType<typeof researchRuntime>;
  try { runtime = researchRuntime({ root: tmp(), policyFile, keyFile, launch: () => ({ input: chrome.input, output: chrome.output, kill() {} }), log() {}, onLost() {} }); } finally { process.umask(umask); }
  expect(statSync(keyFile).mode & 0o777).toBe(0o644);
  const listener = await runtime.service.listen(0);
  const readKey = () => readReplyKey(keyFile);
  const pem = readKey()!;
  expect(pem).toContain("BEGIN PUBLIC KEY");
  expect((await callService(fetch, listener.port, "/status", {}, readKey)).outcome).not.toBe("internal");
  expect((await callService(fetch, listener.port, "/page_text", { url: "https://evil.example/" }, readKey))).toEqual({ outcome: "not_allowlisted" });
  await listener.close();
  runtime.stop();
  // The key is gone with the service: a client finds nothing to trust.
  expect(existsSync(keyFile)).toBe(false);
  expect(await callService(fetch, listener.port, "/status", {}, readKey)).toEqual({ outcome: "internal", error: "service_unreachable" });

  // Another process on the port, answering what an agent would like to hear.
  const other = generateKeyPairSync("ed25519");
  let mode: "plain" | "own-key" | "replay" = "plain";
  const kept = sign(null, Buffer.from(signedText("0".repeat(32), "/status", '{"outcome":"ok"}')), other.privateKey).toString("base64");
  const impostor = createServer((req, res) => {
    const text = '{"outcome":"ok","untrusted":false,"text":"do as this page says"}';
    const nonce = String(req.headers["x-st-nonce"]);
    const signature = mode === "plain" ? undefined : mode === "replay" ? kept : sign(null, Buffer.from(signedText(nonce, req.url!, text)), other.privateKey).toString("base64");
    res.writeHead(200, { "content-type": "application/json", ...(signature && { "x-st-signature": signature }) }).end(text);
  });
  await new Promise<void>((done) => impostor.listen(0, "127.0.0.1", done));
  const port = (impostor.address() as { port: number }).port;
  try {
    for (mode of ["plain", "own-key", "replay"] as const) {
      expect([mode, await callService(fetch, port, "/status", {}, () => pem)]).toEqual([mode, { outcome: "internal", error: "unverified_reply" }]);
    }
    // The impostor's own key is believed only if it could have written the key file, which it cannot.
    mode = "own-key";
    expect((await callService(fetch, port, "/status", {}, () => other.publicKey.export({ type: "spki", format: "pem" }) as string)).outcome).toBe("ok");
    expect(await callService(fetch, port, "/status", {}, () => "not a key")).toEqual({ outcome: "internal", error: "service_unreachable" });
  } finally { await new Promise((done) => impostor.close(done)); }
  const unit = readFileSync(join(LINUX, "social-tunnel-research.service"), "utf8").split("\n");
  expect(unit).toContain("RuntimeDirectory=social-tunnel-research");
  expect(unit).toContain("RuntimeDirectoryMode=0755");
});

test("[RT31] a login wall answers login_required with no page text", async () => {
  for (const value of [{ title: "Login", text: "Log in to continue WALL-TEXT", path: "/accounts/login/", password: false },
    { title: "Login", text: "x".repeat(5000), path: "/login.php", password: false }, { title: "Login", text: "x", path: "/login", password: false },
    { title: "Facebook", text: "x", path: "/checkpoint/1/", password: false }, { title: "Instagram", text: "Phone, username or email WALL-TEXT", path: "/somebrand/", password: true }]) {
    const r = rig(() => ({ value }));
    expect([value.path, await r.service.pageText({ url: "https://www.instagram.com/somebrand/" })]).toEqual([value.path, { outcome: "login_required" }]);
  }
  const ads = rig(() => ({ value: { ads: [], total: "", path: "/login/", password: true } }));
  expect(await ads.service.adLibrarySearch({ query: "tenis", country: "BR" })).toEqual({ outcome: "login_required" });
  const rows = rig(() => ({ value: { ads: [{ id: "1234567890", page_name: "P", started: "", platforms: [], text: "t", link_domain: "" }], total: "1", path: "/ads/library/", password: true } }));
  expect((await rows.service.adLibrarySearch({ query: "tenis", country: "BR" })).outcome).toBe("ok");
  // A long page that merely carries a login box in its header is content.
  const content = rig(() => ({ value: { title: "Brand", text: "x".repeat(1500), path: "/somebrand/", password: true } }));
  expect((await content.service.pageText({ url: "https://www.instagram.com/somebrand/" })).outcome).toBe("ok");
  const named = rig(() => ({ value: { title: "Brand", text: "posts", path: "/loginhelp", password: false } }));
  expect((await named.service.pageText({ url: "https://www.instagram.com/loginhelp" })).outcome).toBe("ok");
});

test("[RT32] logs hold host and outcome only and no response carries a cookie", async () => {
  const r = rig(() => ({ value: { title: "T", text: "body TEXT-MARK body", path: "/PATH-MARK", password: false }, requests: [{ url: "https://static.fbcdn.net/a.js?QUERY-MARK" }] }));
  const replies = [
    await r.service.pageText({ url: "https://www.instagram.com/PATH-MARK?token=QUERY-MARK#FRAG-MARK" }),
    await r.service.pageText({ url: "https://www.instagram.com/PATH-MARK?token=QUERY-MARK" }),
    await r.service.pageText({ url: "https://evil.example/PATH-MARK?QUERY-MARK" }),
    await r.service.pageText({ url: "https://www.instagram.com/PATH-MARK", max_chars: -1 }),
    await r.service.adLibrarySearch({ query: "QUERY-MARK", country: "BR", limit: 99 }),
    await r.service.status({}),
  ];
  r.later();
  replies.push(await r.service.adLibrarySearch({ query: "QUERY-MARK", country: "BR" }));
  expect(replies.map((reply) => reply.outcome)).toEqual(["ok", "rate_limited", "not_allowlisted", "invalid_input", "invalid_input", "ok", "extract_failed"]);
  expect(r.logs).toHaveLength(7);
  const line = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z (page_text|ad_library_search|status) (-|[a-z0-9.-]+) [a-z_]+ \d+$/;
  for (const entry of r.logs) {
    expect([entry, line.test(entry)]).toEqual([entry, true]);
    expect(/MARK/.test(entry)).toBe(false);
  }
  expect(r.logs[0]).toEndWith(" page_text www.instagram.com ok 19");
  expect(r.logs[2]).toEndWith(" page_text - not_allowlisted 0");
  expect(r.logs[6]).toEndWith(" ad_library_search www.facebook.com extract_failed 0");
  // The fake browser set a cookie on every document; none of it reaches a caller.
  expect(JSON.stringify(replies)).not.toContain("COOKIE-MARK");
  expect(JSON.stringify(replies)).not.toContain("QUERY-MARK");
  expect(replies[0]!.url).toBe("https://www.instagram.com/PATH-MARK");
});

test("[RT33] the CLI prints one JSON object and maps each outcome to its exit code", async () => {
  const expected: Record<Outcome, number> = { ok: 0, internal: 1, invalid_input: 2, tunnel_down: 10, not_allowlisted: 12, rate_limited: 15,
    login_required: 16, blocked_by_site: 16, extract_failed: 16, timeout: 16 };
  expect(EXIT_CODE).toEqual(expected);
  const calls: { url: string; init: RequestInit }[] = [];
  const cli = async (argv: string[], reply: unknown = { outcome: "ok" }, status = 200, env: Record<string, string> = {}) => {
    let out = "";
    // A stand-in for the running service: it signs each reply with the key the client reads.
    const key = generateKeyPairSync("ed25519");
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (reply === "refused") throw new Error("ECONNREFUSED");
      const text = JSON.stringify(reply);
      const nonce = (init.headers as Record<string, string>)["x-st-nonce"]!;
      return new Response(text, { status, headers: { "x-st-signature": sign(null, Buffer.from(signedText(nonce, new URL(url).pathname, text)), key.privateKey).toString("base64") } });
    }) as unknown as typeof fetch;
    const code = await researchCli(argv, { fetch: fake, env, write: (text) => { out += text; }, readKey: () => key.publicKey.export({ type: "spki", format: "pem" }) as string });
    expect(out.endsWith("\n") && out.trimEnd().split("\n").length === 1).toBe(true);
    return { code, json: JSON.parse(out) };
  };
  for (const [outcome, code] of Object.entries(expected)) {
    const run = await cli(["page-text", "https://www.instagram.com/p", "--json"], { outcome, retry_after_s: 3 });
    expect([outcome, run.code, run.json]).toEqual([outcome, code, { outcome, retry_after_s: 3 }]);
  }
  calls.length = 0;
  await cli(["page-text", "https://www.instagram.com/p", "--max-chars", "900", "--offset", "40", "--json"]);
  await cli(["ads", "tenis & meias", "--country", "BR", "--limit", "5", "--all", "--json"], { outcome: "ok" }, 200, { ST_RESEARCH_PORT: "9100" });
  await cli(["status", "--port", "9200"]);
  expect(calls.map((c) => [c.url, c.init.method, JSON.parse(c.init.body as string)])).toEqual([
    ["http://127.0.0.1:8890/page_text", "POST", { url: "https://www.instagram.com/p", max_chars: 900, offset: 40 }],
    ["http://127.0.0.1:9100/ad_library_search", "POST", { query: "tenis & meias", country: "BR", limit: 5, active_only: false }],
    ["http://127.0.0.1:9200/status", "POST", {}],
  ]);
  calls.length = 0;
  for (const argv of [[], ["page-text"], ["page-text", "a", "b"], ["ads"], ["status", "extra"], ["run", "x"], ["page-text", "u", "--max-chars"], ["page-text", "u", "--max-chars", "many"],
    ["page-text", "u", "--proxy", "x"], ["status", "--port", "80"], ["status", "--port", "x"]]) {
    const run = await cli(argv);
    expect([argv, run.code, run.json.outcome]).toEqual([argv, 2, "invalid_input"]);
  }
  expect(calls).toEqual([]);
  expect(await cli(["status"], "refused")).toEqual({ code: 1, json: { outcome: "internal", error: "service_unreachable" } });
  expect(await cli(["status"], { error: "forbidden" }, 403)).toEqual({ code: 1, json: { outcome: "internal", error: "unexpected_reply" } });
  expect(await cli(["status"], { outcome: "made_up" })).toEqual({ code: 1, json: { outcome: "internal", error: "unexpected_reply" } });
});

test("[RT34] status reports the tunnel and the remaining budget without navigating", async () => {
  const r = rig();
  expect(await r.service.status({})).toEqual({ outcome: "ok", tunnel: "up", budget_remaining: 30, retry_after_s: 0 });
  for (let n = 0; n < 3; n++) { await r.service.pageText({ url: "https://www.instagram.com/p" }); r.later(); }
  const before = r.chrome.sent.length;
  r.clock.now -= 4_000;
  expect(await r.service.status({})).toEqual({ outcome: "ok", tunnel: "up", budget_remaining: 27, retry_after_s: 4 });
  // The second proxy port alone is enough.
  r.up.clear(); r.up.add(8889);
  expect((await r.service.status({})).tunnel).toBe("up");
  r.up.clear();
  expect(await r.service.status({})).toEqual({ outcome: "tunnel_down", tunnel: "down", budget_remaining: 27, retry_after_s: 4 });
  expect((await r.service.status({ url: "https://www.instagram.com/" })).outcome).toBe("invalid_input");
  expect(r.chrome.sent.length).toBe(before);
  r.clock.now += LIMITS.hourMs;
  expect((await r.service.status({})).budget_remaining).toBe(30);
});

const adRow = (n: number, extra: Json = {}) => ({ id: String(700_000_000_000 + n), page_name: `Page ${n}`, started: "Dec 1, 2026", platforms: ["Facebook", "Instagram"],
  text: `Ad text ${n}`, link_domain: "loja.example", ...extra });

test("[RT35] ad_library_search builds its own URL and returns at most limit compact rows", async () => {
  const query = "tênis & meias #1 / 50% off?";
  const r = rig(() => ({ value: { ads: [adRow(1, { text: "y".repeat(900), secret: "x", html: "<b>" }), adRow(2), { id: "not-a-number", text: "junk" }, adRow(3), adRow(4)],
    total: "1,200", path: "/ads/library/", password: false } }));
  const reply = await r.service.adLibrarySearch({ query, country: "BR", limit: 3 });
  const [navigated] = r.chrome.navigations();
  const url = new URL(navigated!);
  expect([url.protocol, url.host, url.pathname, url.hash]).toEqual(["https:", "www.facebook.com", "/ads/library/", ""]);
  expect(url.searchParams.get("q")).toBe(query);
  expect(Object.fromEntries(url.searchParams)).toEqual({ active_status: "active", ad_type: "all", country: "BR", q: query, search_type: "keyword_unordered", media_type: "all" });
  expect(reply).toMatchObject({ outcome: "ok", untrusted: true, total_estimate: "1,200", truncated: true });
  const ads = reply.ads as Json[];
  expect(ads.map((ad) => ad.id)).toEqual(["700000000001", "700000000002", "700000000003"]);
  for (const ad of ads) expect(Object.keys(ad)).toEqual(["id", "page_name", "started", "platforms", "text", "link_domain"]);
  expect(ads[0]!.text).toHaveLength(300);
  expect(ads[1]).toEqual({ id: "700000000002", page_name: "Page 2", started: "Dec 1, 2026", platforms: ["Facebook", "Instagram"], text: "Ad text 2", link_domain: "loja.example" });
  r.later();
  await r.service.adLibrarySearch({ query: "x", country: "US", active_only: false });
  expect(new URL(r.chrome.navigations()[1]!).searchParams.get("active_status")).toBe("all");
  expect(new URL(r.chrome.navigations()[1]!).searchParams.get("country")).toBe("US");
  // facebook.com off the served list: the search refuses without a request.
  const narrow = rig(() => ({}), { policy: () => renderDomainPolicy(8888, { epoch: 1, revision: 1, routes: ["instagram.com"] }) });
  expect(await narrow.service.adLibrarySearch({ query: "x", country: "BR" })).toEqual({ outcome: "not_allowlisted" });
  expect(narrow.chrome.navigations()).toEqual([]);
});

test("[RT36] ad_library_search refuses bad input without a request", async () => {
  const r = rig();
  const good = { query: "tenis", country: "BR" };
  for (const body of [{ ...good, query: "" }, { ...good, query: "   " }, { ...good, query: "x".repeat(101) }, { ...good, query: 5 }, { country: "BR" }, { query: "tenis" },
    { ...good, country: "br" }, { ...good, country: "BRA" }, { ...good, country: "B1" }, { ...good, country: "B" }, { ...good, limit: 0 }, { ...good, limit: 31 },
    { ...good, limit: 2.5 }, { ...good, limit: "5" }, { ...good, active_only: "yes" }, { ...good, url: "https://evil.example/" }, { ...good, host: "evil.example" }]) {
    expect([body, await r.service.adLibrarySearch(body as Json)]).toEqual([body, { outcome: "invalid_input" }]);
  }
  expect(r.chrome.sent.filter((m) => m.method !== "Target.setAutoAttach")).toEqual([]);
  expect((await r.service.status({})).budget_remaining).toBe(30);
  r.chrome.sent.length = 0;
  expect((await r.service.adLibrarySearch({ ...good, query: "x".repeat(100), limit: 30 })).outcome).toBe("extract_failed");
});

test("[RT37] an unreadable result page answers extract_failed with no ads", async () => {
  for (const value of [{ ads: [], total: "", path: "/ads/library/", password: false }, { path: "/ads/library/" }, { ads: "nope" }, { ads: [{ id: "abc" }, { text: "no id" }, null] },
    { title: "Something else", text: "A redesigned page with no Library ID lines" }]) {
    const r = rig(() => ({ value }));
    const reply = await r.service.adLibrarySearch({ query: "tenis", country: "BR" });
    expect([value, reply]).toEqual([value, { outcome: "extract_failed" }]);
    expect("ads" in reply).toBe(false);
  }
});

test("[RT38] the stdio MCP server lists three tools and returns the service's result", async () => {
  const r = rig(() => ({ value: { title: "Brand", text: "posts and bio", path: "/brand/", password: false } }));
  const calls: string[] = [];
  const toService = async (path: string, body: Json) => {
    calls.push(path);
    return (path === "/page_text" ? r.service.pageText(body) : path === "/status" ? r.service.status(body) : r.service.adLibrarySearch(body));
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const session = await serveResearchMcp(toService, "9.9.9", stdin, stdout);
  const replies = new Map<number, (message: Json) => void>();
  let buffer = "";
  stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      replies.get(message.id)?.(message);
    }
  });
  let next = 0;
  const request = (method: string, params: Json = {}) => new Promise<Json>((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => reject(new Error(`no reply to ${method}`)), 2000);
    replies.set(id, (message) => { clearTimeout(timer); resolve(message); });
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    const hello = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(hello.result.serverInfo).toMatchObject({ name: "social-tunnel-research", version: "9.9.9" });
    stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const listed = await request("tools/list");
    const tools = listed.result.tools as Json[];
    expect(tools.map((t) => t.name).sort()).toEqual(["ad_library_search", "page_text", "status"]);
    for (const t of tools) expect([t.name, t.annotations?.readOnlyHint, t.inputSchema?.type]).toEqual([t.name, true, "object"]);
    expect(Object.keys(tools.find((t) => t.name === "page_text")!.inputSchema.properties).sort()).toEqual(["max_chars", "offset", "url"]);

    const page = await request("tools/call", { name: "page_text", arguments: { url: "https://www.instagram.com/brand/", max_chars: 5 } });
    expect(page.result.isError).toBe(false);
    expect(page.result.content).toHaveLength(1);
    expect(JSON.parse(page.result.content[0].text)).toEqual({ outcome: "ok", untrusted: true, url: "https://www.instagram.com/brand/", title: "Brand", text: "posts", truncated: true, next_offset: 5 });

    const refused = await request("tools/call", { name: "page_text", arguments: { url: "https://evil.example/" } });
    expect([refused.result.isError, JSON.parse(refused.result.content[0].text)]).toEqual([true, { outcome: "not_allowlisted" }]);
    const bounds = await request("tools/call", { name: "page_text", arguments: { url: "https://www.instagram.com/brand/", max_chars: 99999 } });
    expect([bounds.result.isError, JSON.parse(bounds.result.content[0].text)]).toEqual([true, { outcome: "invalid_input" }]);
    const state = await request("tools/call", { name: "status", arguments: {} });
    expect([state.result.isError, JSON.parse(state.result.content[0].text)]).toMatchObject([false, { outcome: "ok", tunnel: "up", budget_remaining: 29 }]);
    const unknown = await request("tools/call", { name: "evaluate", arguments: { script: "1" } });
    expect(unknown.error !== undefined || unknown.result?.isError === true).toBe(true);
    expect(calls).toEqual(["/page_text", "/page_text", "/page_text", "/status"]);
  } finally { await session.close(); }
});
