// The research service: three read verbs on a loopback HTTP port. It answers with compact JSON and
// never with anything the browser holds besides the visible text it was asked for.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { allowedTarget, clean, createLimiter, LIMITS, type Outcome, type ServedPolicy } from "./research-core";
import type { ResearchBrowser, Visit } from "./research-browser";

type Json = Record<string, unknown>;
export type Reply = { outcome: Outcome } & Json;

export interface ServiceOptions {
  browser: ResearchBrowser;
  // The served allowlist and proxy ports, or null when they cannot be read.
  policy(): ServedPolicy | null;
  // True when something accepts a TCP connection on this loopback port.
  listening(port: number): Promise<boolean>;
  now?: () => number;
  log?: (line: string) => void;
  // Signs what a reply's signature covers. With it, a client can tell this service from another
  // process that took its port.
  sign?: (data: string) => string;
}

// What a reply's signature covers: the caller's nonce, the path asked and the exact body sent back.
export const signedText = (nonce: string, path: string, body: string) => `${nonce}\n${path}\n${body}`;
export const NONCE = /^[0-9a-f]{32}$/;

const AD_LIBRARY = "https://www.facebook.com/ads/library/";
const LOGIN_PATH = /^\/(login|accounts\/login|checkpoint)(\/|\.php|$)/;
const fields = (body: Json, allowed: string) => Object.keys(body).every((key) => allowed.split(" ").includes(key));
const integer = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

export function createResearchService(options: ServiceOptions) {
  const now = options.now ?? Date.now;
  const limiter = createLimiter(now);
  const log = (tool: string, host: string, reply: Reply, chars = 0) => {
    options.log?.(`${new Date(now()).toISOString()} ${tool} ${host} ${reply.outcome} ${chars}`);
    return reply;
  };
  const failed = (visit: Exclude<Visit, { kind: "ok" }>): Reply =>
    ({ outcome: visit.kind === "off_list" ? "not_allowlisted" : visit.kind });
  // A page that asks for a password instead of showing content is a login wall.
  const loginWall = (value: Json, text: string) =>
    LOGIN_PATH.test(String(value.path)) || (value.password === true && text.length < 1500);

  async function visit(tool: string, url: URL, read: "page" | "ads", scrolls: number, done: (value: Json) => Reply & { chars?: number }): Promise<Reply> {
    const wait = limiter.wait();
    if (wait > 0) return log(tool, url.hostname, { outcome: "rate_limited", retry_after_s: wait });
    return limiter.run(async () => {
      let result: Visit;
      try { result = await options.browser.visit(url.href, read, scrolls); } catch { result = { kind: "internal" }; }
      if (result.kind !== "ok") return log(tool, url.hostname, failed(result));
      const { chars = 0, ...reply } = done(result.value);
      return log(tool, url.hostname, reply as Reply, chars);
    });
  }

  async function pageText(body: Json): Promise<Reply> {
    const maxChars = body.max_chars ?? LIMITS.defaultChars;
    const offset = body.offset ?? 0;
    if (!fields(body, "url max_chars offset") || typeof body.url !== "string" || !integer(maxChars, 1, LIMITS.maxChars) || !integer(offset, 0, Number.MAX_SAFE_INTEGER)) {
      return log("page_text", "-", { outcome: "invalid_input" });
    }
    const policy = options.policy();
    if (!policy) return log("page_text", "-", { outcome: "tunnel_down" });
    const url = allowedTarget(body.url, policy.routes);
    if (!url) return log("page_text", "-", { outcome: "not_allowlisted" });
    return visit("page_text", url, "page", 0, (value) => {
      const all = clean(value.text, LIMITS.pageChars);
      if (loginWall(value, all)) return { outcome: "login_required" };
      const text = all.slice(offset, offset + maxChars);
      const truncated = offset + maxChars < all.length;
      return { outcome: "ok", untrusted: true, url: `${url.origin}${url.pathname}`, title: clean(value.title, 200), text, truncated,
        next_offset: truncated ? offset + maxChars : null, chars: text.length };
    });
  }

  async function adLibrarySearch(body: Json): Promise<Reply> {
    const limit = body.limit ?? 10;
    const activeOnly = body.active_only ?? true;
    if (!fields(body, "query country limit active_only") || typeof body.query !== "string" || body.query.trim() === "" || body.query.length > LIMITS.query ||
        typeof body.country !== "string" || !/^[A-Z]{2}$/.test(body.country) || !integer(limit, 1, LIMITS.ads) || typeof activeOnly !== "boolean") {
      return log("ad_library_search", "-", { outcome: "invalid_input" });
    }
    const policy = options.policy();
    if (!policy) return log("ad_library_search", "-", { outcome: "tunnel_down" });
    // The service builds the URL itself: an agent chooses words, never a host or a path.
    const url = new URL(AD_LIBRARY);
    url.search = new URLSearchParams({ active_status: activeOnly ? "active" : "all", ad_type: "all", country: body.country, q: body.query,
      search_type: "keyword_unordered", media_type: "all" }).toString();
    if (!allowedTarget(url.href, policy.routes)) return log("ad_library_search", "-", { outcome: "not_allowlisted" });
    return visit("ad_library_search", url, "ads", Math.min(LIMITS.scrolls, Math.ceil(limit / 6)), (value) => {
      const rows = Array.isArray(value.ads) ? value.ads as Json[] : [];
      // A login box beside real rows is the page's own header, not a wall.
      if (LOGIN_PATH.test(String(value.path)) || (value.password === true && rows.length === 0)) return { outcome: "login_required" };
      const ads = rows.filter((ad) => typeof ad?.id === "string" && /^\d{6,20}$/.test(ad.id)).slice(0, limit).map((ad) => ({
        id: ad.id as string, page_name: clean(ad.page_name, 80), started: clean(ad.started, 40),
        platforms: (Array.isArray(ad.platforms) ? ad.platforms : []).slice(0, 5).map((p) => clean(p, 20)),
        text: clean(ad.text, LIMITS.adText), link_domain: clean(ad.link_domain, 80),
      }));
      // No rows means the page was not what the reader expects. Say so; never guess.
      if (ads.length === 0) return { outcome: "extract_failed" };
      return { outcome: "ok", untrusted: true, total_estimate: clean(value.total, 20), ads, truncated: rows.length > ads.length,
        chars: ads.reduce((sum, ad) => sum + ad.text.length, 0) };
    });
  }

  async function status(body: Json): Promise<Reply> {
    if (Object.keys(body).length > 0) return log("status", "-", { outcome: "invalid_input" });
    const policy = options.policy();
    let up = false;
    for (const port of policy?.ports ?? []) if (await options.listening(port)) { up = true; break; }
    return log("status", "-", { outcome: up ? "ok" : "tunnel_down", tunnel: up ? "up" : "down", budget_remaining: limiter.remaining(), retry_after_s: limiter.wait() });
  }

  const TOOLS: Record<string, (body: Json) => Promise<Reply>> = { "/page_text": pageText, "/ad_library_search": adLibrarySearch, "/status": status };

  // The HTTP face. Anything a browser could send on its own (a page in an agent's Chrome reaching
  // for loopback) is refused before a tool runs.
  function listen(port: number) {
    let authority = "";
    const answer = (res: ServerResponse, code: number, body: unknown, proof?: { nonce: unknown; path: string }) => {
      const text = JSON.stringify(body) + "\n";
      const signature = proof && options.sign && typeof proof.nonce === "string" && NONCE.test(proof.nonce) ? options.sign(signedText(proof.nonce, proof.path, text)) : undefined;
      res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store", connection: "close",
        ...(signature && { "x-st-signature": signature }) });
      res.end(text);
    };
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const refuse = (code: number, error: string) => { req.resume(); answer(res, code, { error }); };
      if (req.headers.host !== authority || req.headers.origin !== undefined || Object.keys(req.headers).some((h) => h.startsWith("sec-fetch-"))) return refuse(403, "forbidden");
      const tool = TOOLS[req.url ?? ""];
      if (!tool) return refuse(404, "not_found");
      if (req.method !== "POST") return refuse(405, "method_not_allowed");
      if (!/^application\/json(;|$)/i.test(req.headers["content-type"] ?? "")) return refuse(415, "unsupported_media_type");
      if (Number(req.headers["content-length"] ?? 0) > LIMITS.bodyBytes) return refuse(413, "too_large");
      const chunks: Buffer[] = [];
      let size = 0;
      const slow = setTimeout(() => req.destroy(), 5000);
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > LIMITS.bodyBytes) { clearTimeout(slow); req.removeAllListeners("data"); refuse(413, "too_large"); } else chunks.push(chunk);
      });
      req.on("end", () => {
        clearTimeout(slow);
        if (size > LIMITS.bodyBytes || res.headersSent) return;
        let body: unknown;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { body = null; }
        const run = typeof body === "object" && body !== null && !Array.isArray(body) ? tool(body as Json) : Promise.resolve<Reply>({ outcome: "invalid_input" });
        run.catch((): Reply => ({ outcome: "internal" })).then((reply) => answer(res, 200, reply, { nonce: req.headers["x-st-nonce"], path: req.url ?? "" }));
      });
    });
    server.headersTimeout = 5000;
    return new Promise<{ port: number; address: string; close(): Promise<void> }>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        const bound = server.address() as { port: number; address: string };
        authority = `127.0.0.1:${bound.port}`;
        resolve({ port: bound.port, address: bound.address, close: () => new Promise((done) => server.close(() => done())) });
      });
    });
  }

  return { pageText, adLibrarySearch, status, listen };
}
