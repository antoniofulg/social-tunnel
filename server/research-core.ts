// The research service's rules that need no browser: which URLs it may touch, what it may say back,
// how often it may act, and how it reads the list the server's Chrome is bound to.
import { isAllowed, normalizeHost } from "../src/host";
import { MAX_ROUTE_PORTS, renderDomainPolicy } from "../src/domain-policy";

export const LIMITS = {
  maxChars: 20_000, defaultChars: 6_000, pageChars: 200_000, scrolls: 5, loadMs: 30_000,
  spacingMs: 10_000, perHour: 30, hourMs: 3_600_000, bodyBytes: 4096, adText: 300, ads: 30, query: 100,
} as const;

export type Outcome = "ok" | "invalid_input" | "not_allowlisted" | "tunnel_down" | "login_required" | "blocked_by_site" |
  "rate_limited" | "timeout" | "extract_failed" | "internal";

// Exit codes of the CLI, one per outcome. 10 and 12 mean the same as in `social-tunnel`.
export const EXIT_CODE: Record<Outcome, number> = {
  ok: 0, internal: 1, invalid_input: 2, tunnel_down: 10, not_allowlisted: 12, rate_limited: 15,
  login_required: 16, blocked_by_site: 16, extract_failed: 16, timeout: 16,
};

export interface ServedPolicy { routes: readonly string[]; ports: readonly number[] }

// Reads the mandatory Chrome policy the supervisor wrote. Only the exact bytes the supervisor renders
// are accepted, so the list used here is the list the browser is bound to, or nothing.
export function parseServedPolicy(text: string): ServedPolicy | null {
  try {
    const url = JSON.parse(text)?.ProxySettings?.ProxyPacUrl;
    const prefix = "data:application/x-ns-proxy-autoconfig;base64,";
    if (typeof url !== "string" || !url.startsWith(prefix)) return null;
    const pac = Buffer.from(url.slice(prefix.length), "base64").toString("utf8");
    const routes: unknown = JSON.parse(/^  var routes = (\[.*\]);$/m.exec(pac)?.[1] ?? "null");
    const witness = /^  var witness = "\.e(\d{1,15})\.r(\d{1,15})\.pac\.invalid";$/m.exec(pac);
    const ports = [...(/^  return "DIRECT";$/m.test(pac) ? pac.matchAll(/PROXY 127\.0\.0\.1:(\d{1,5})/g) : [])].map((m) => Number(m[1]));
    const order = [...new Set(ports)];
    if (!Array.isArray(routes) || !routes.every((r): r is string => typeof r === "string" && normalizeHost(r) === r) || !witness ||
        order.length === 0 || order.length > MAX_ROUTE_PORTS) return null;
    const revision = { epoch: Number(witness[1]), revision: Number(witness[2]), routes };
    const same = (candidate: string) => candidate === text;
    if (!same(renderDomainPolicy(order[0]!, { ...revision, ports: order })) && !(order.length === 1 && same(renderDomainPolicy(order[0]!, revision)))) return null;
    return { routes, ports: order };
  } catch { return null; }
}

const LOCAL_SCHEMES = new Set(["data:", "blob:", "about:"]);

// The one rule for every URL the research browser may request: https, port 443, a DNS name on the list.
export function allowedUrl(raw: string, routes: readonly string[], local = false): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (local && LOCAL_SCHEMES.has(url.protocol)) return true;
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return false;
  const host = normalizeHost(url.hostname);
  // normalizeHost accepts digits and dots, so an IPv4 literal needs its own refusal.
  if (!host || !host.includes(".") || /^[0-9.]+$/.test(host) || /^\d+$/.test(host.slice(host.lastIndexOf(".") + 1))) return false;
  return isAllowed(host, routes);
}

// A URL an agent may name: the rule above, and written as it will be requested (no explicit port at all).
export function allowedTarget(raw: unknown, routes: readonly string[]): URL | null {
  if (typeof raw !== "string" || raw.length > 2048 || !allowedUrl(raw, routes)) return null;
  const authority = /^https:\/\/([^/?#]*)/i.exec(raw)?.[1] ?? "@";
  return /[@:\[\]]/.test(authority) ? null : new URL(raw);
}

// Page content is untrusted. Control, bidirectional and tag characters can hide instructions from a
// person reading the same text. No control, format, private-use or unassigned character leaves the
// service, nor a variation selector or a blank filler. A line break becomes " | ".
export function clean(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFE00-\uFE0F\uFFA0\u{E0100}-\u{E01EF}]/gu, (c) => c === "\n" ? c : "")
    .split("\n").map((line) => line.trim()).filter(Boolean).join(" | ")
    .slice(0, max);
}

// One navigation at a time, a pause between starts and an hourly cap, for every caller together.
export function createLimiter(now: () => number) {
  let busy = false;
  let starts: number[] = [];
  const prune = () => { starts = starts.filter((t) => now() - t < LIMITS.hourMs); };
  return {
    remaining() { prune(); return LIMITS.perHour - starts.length; },
    // Seconds until a start would be allowed, 0 when one is allowed now.
    wait(): number {
      prune();
      const last = starts.at(-1);
      const spacing = last === undefined ? 0 : LIMITS.spacingMs - (now() - last);
      const hourly = starts.length >= LIMITS.perHour ? starts[0]! + LIMITS.hourMs - now() : 0;
      return Math.ceil(Math.max(busy ? 1000 : 0, spacing, hourly, 0) / 1000);
    },
    async run<T>(work: () => Promise<T>): Promise<T> {
      busy = true;
      starts.push(now());
      try { return await work(); } finally { busy = false; }
    },
  };
}
