#!/usr/bin/env bun
// st-research: read-only research on allowlisted sites through the tunnel.
//   st-research serve                      the service (run by its systemd unit)
//   st-research page-text <url> [--max-chars n] [--offset n]
//   st-research ads <query> --country BR [--limit n] [--all]
//   st-research status
//   st-research mcp                        the same three tools as a stdio MCP server
import { spawn } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomBytes, sign as signData, verify as verifyData } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import pkg from "../package.json";
import { CHROME } from "./domain-linux-platform";
import { openResearchBrowser } from "./research-browser";
import { allowedUrl, EXIT_CODE, parseServedPolicy, type Outcome } from "./research-core";
import { createResearchService, signedText, type Reply } from "./research-service";

export const DEFAULT_PORT = 8890;
const VERSION: string = pkg.version;
export const PROFILE_ROOT = "/var/lib/st-research";
// Where the running service leaves the public half of its reply key. Only its own account can write there.
export const KEY_FILE = "/run/social-tunnel-research/reply.pub";
const POLICY_FILE = "/etc/opt/chrome/policies/managed/social-tunnel.json";

// The same Chrome binary the mandatory policy governs, with its sandbox on and no proxy of its own:
// where it may go is decided by that policy and by the unit's network limits, not by a flag here.
export function chromeLaunch(root = PROFILE_ROOT) {
  const profile = join(root, "profile");
  return {
    file: CHROME,
    args: ["--headless=new", "--remote-debugging-pipe", "--disable-setuid-sandbox", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-extensions", "--disable-dev-shm-usage",
      "--disk-cache-size=33554432", "--media-cache-size=33554432", "--lang=en-US", `--user-data-dir=${profile}`, "--profile-directory=Default", "about:blank"],
    // No stdin, and stdout and stderr go nowhere: Chrome's own messages can quote URLs. Descriptors 3 and 4 are the private CDP pipe.
    options: { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] as const, env: { HOME: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, PATH: "/usr/bin:/bin" } },
  };
}

// The profile holds whatever the sites stored. Nothing of it survives a start or a stop.
export function resetProfile(root = PROFILE_ROOT) {
  mkdirSync(root, { recursive: true });
  for (const entry of readdirSync(root)) rmSync(join(root, entry), { recursive: true, force: true });
}

const listening = (port: number) => new Promise<boolean>((resolve) => {
  const socket = connect({ host: "127.0.0.1", port });
  const done = (up: boolean) => { socket.destroy(); resolve(up); };
  socket.setTimeout(1000, () => done(false));
  socket.once("connect", () => done(true));
  socket.once("error", () => done(false));
});

const portOf = (raw: string | undefined) => {
  const port = Number(raw ?? DEFAULT_PORT);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
};

export interface ChromeHandle { input: Writable; output: Readable; kill(): void }
export interface RuntimeOptions {
  root: string;
  policyFile: string;
  // Where to publish the reply key. Without it replies are unsigned and the clients refuse them.
  keyFile?: string;
  launch(spec: ReturnType<typeof chromeLaunch>): ChromeHandle;
  log(line: string): void;
  onLost(): void;
}

// Everything `serve` wires together: the emptied profile, the browser, the request filter bound to
// the served policy, and the service. `stop` ends the browser and empties the profile again.
export function researchRuntime(o: RuntimeOptions) {
  const policy = () => { try { return parseServedPolicy(readFileSync(o.policyFile, "utf8")); } catch { return null; } };
  resetProfile(o.root);
  const chrome = o.launch(chromeLaunch(o.root));
  const browser = openResearchBrowser({
    input: chrome.input, output: chrome.output,
    allowed: (url) => { const p = policy(); return p !== null && allowedUrl(url, p.routes, true); },
    proxyPorts: () => policy()?.ports ?? [],
    onLost: o.onLost,
  });
  // A new key for every run. A process that takes the port while the service is down cannot sign with it.
  const key = generateKeyPairSync("ed25519");
  if (o.keyFile) {
    writeFileSync(`${o.keyFile}.tmp`, key.publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 });
    // The unit's umask keeps files private; this one is public by design.
    chmodSync(`${o.keyFile}.tmp`, 0o644);
    renameSync(`${o.keyFile}.tmp`, o.keyFile);
  }
  const service = createResearchService({ browser, policy, listening, log: o.log, sign: (data) => signData(null, Buffer.from(data), key.privateKey).toString("base64") });
  const stop = () => { chrome.kill(); try { resetProfile(o.root); } catch {} if (o.keyFile) rmSync(o.keyFile, { force: true }); };
  return { service, stop };
}

async function serve(env: NodeJS.ProcessEnv): Promise<number> {
  const port = portOf(env.ST_RESEARCH_PORT);
  if (port === null) { console.error("st-research: ST_RESEARCH_PORT must be a port from 1024 to 65535"); return 2; }
  let end = (code: number): void => process.exit(code);
  const runtime = researchRuntime({
    root: env.ST_RESEARCH_PROFILE ?? PROFILE_ROOT,
    policyFile: env.ST_POLICY_FILE ?? POLICY_FILE,
    keyFile: env.ST_RESEARCH_KEY ?? KEY_FILE,
    launch(spec) {
      const chrome = spawn(spec.file, spec.args, { ...spec.options, stdio: [...spec.options.stdio] });
      chrome.once("exit", () => { console.error("st-research: the research browser stopped"); end(1); });
      chrome.once("error", () => { console.error("st-research: the research browser did not start"); end(1); });
      return { input: chrome.stdio[3] as Writable, output: chrome.stdio[4] as Readable, kill: () => { chrome.kill("SIGKILL"); } };
    },
    log: (line) => console.log(line),
    onLost: () => { console.error("st-research: lost the research browser"); end(1); },
  });
  end = (code) => { runtime.stop(); process.exit(code); };
  process.once("SIGTERM", () => end(0));
  process.once("SIGINT", () => end(0));
  const bound = await runtime.service.listen(port);
  console.log(`st-research: serving on ${bound.address}:${bound.port}`);
  return new Promise(() => {});
}

export interface CliIo { fetch: typeof fetch; env: Record<string, string | undefined>; write(text: string): void; readKey?: () => string | null }

// The running service's public reply key, or null when there is none to read.
export const readReplyKey = (file = KEY_FILE) => { try { return readFileSync(file, "utf8"); } catch { return null; } };

// One request to the local service. The reply counts only when the running service signed it:
// the port alone proves nothing, because any local process may listen on it while the service is down.
export async function callService(fetcher: typeof fetch, port: number, path: string, body: Record<string, unknown>, readKey: () => string | null = readReplyKey): Promise<Reply> {
  try {
    const pem = readKey();
    if (pem === null) return { outcome: "internal", error: "service_unreachable" };
    const key = createPublicKey(pem);
    const nonce = randomBytes(16).toString("hex");
    const response = await fetcher(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-st-nonce": nonce },
      body: JSON.stringify(body), signal: AbortSignal.timeout(120_000), redirect: "error" });
    const text = await response.text();
    const signature = response.headers.get("x-st-signature");
    if (key.asymmetricKeyType !== "ed25519" || !signature || !verifyData(null, Buffer.from(signedText(nonce, path, text)), key, Buffer.from(signature, "base64"))) {
      return { outcome: "internal", error: "unverified_reply" };
    }
    const reply = JSON.parse(text) as Reply;
    if (response.status !== 200 || typeof reply?.outcome !== "string" || !Object.hasOwn(EXIT_CODE, reply.outcome)) return { outcome: "internal", error: "unexpected_reply" };
    return reply;
  } catch {
    return { outcome: "internal", error: "service_unreachable" };
  }
}

const USAGE = "usage: st-research page-text <url> [--max-chars n] [--offset n] | ads <query> --country XX [--limit n] [--all] | status   (all accept --port n and --json)";

// The client half: one request to the local service, one JSON object out, one exit code.
export async function researchCli(argv: string[], io: CliIo): Promise<number> {
  const finish = (reply: Reply) => { io.write(JSON.stringify(reply) + "\n"); return EXIT_CODE[reply.outcome] ?? 1; };
  const usage = () => finish({ outcome: "invalid_input", error: USAGE });
  const [verb, ...rest] = argv;
  const flags = new Map<string, string | true>();
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--json" || arg === "--all") flags.set(arg, true);
    else if (["--max-chars", "--offset", "--country", "--limit", "--port"].includes(arg)) {
      const value = rest[++i];
      if (value === undefined) return usage();
      flags.set(arg, value);
    } else if (arg.startsWith("--")) return usage();
    else words.push(arg);
  }
  const number = (flag: string) => flags.has(flag) ? Number(flags.get(flag)) : undefined;
  const drop = (body: Record<string, unknown>) => Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
  let path: string;
  let body: Record<string, unknown>;
  if (verb === "page-text" && words.length === 1) { path = "/page_text"; body = drop({ url: words[0], max_chars: number("--max-chars"), offset: number("--offset") }); }
  else if (verb === "ads" && words.length === 1) {
    path = "/ad_library_search";
    body = drop({ query: words[0], country: flags.get("--country"), limit: number("--limit"), active_only: flags.has("--all") ? false : undefined });
  } else if (verb === "status" && words.length === 0) { path = "/status"; body = {}; }
  else return usage();
  const port = portOf(flags.has("--port") ? String(flags.get("--port")) : io.env.ST_RESEARCH_PORT);
  if (port === null || Object.values(body).some((v) => typeof v === "number" && !Number.isFinite(v))) return usage();
  return finish(await callService(io.fetch, port, path, body, io.readKey));
}

async function mcp(env: NodeJS.ProcessEnv): Promise<number> {
  const port = portOf(env.ST_RESEARCH_PORT);
  if (port === null) { console.error("st-research: ST_RESEARCH_PORT must be a port from 1024 to 65535"); return 2; }
  // The SDK loads only here: the service and the CLI never touch it.
  const { serveResearchMcp } = await import("./research-mcp");
  const session = await serveResearchMcp((path, body) => callService(fetch, port, path, body), VERSION);
  await session.closed;
  return 0;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const run = argv[0] === "serve" && argv.length === 1 ? serve(process.env)
    : argv[0] === "mcp" && argv.length === 1 ? mcp(process.env)
    : researchCli(argv, { fetch, env: process.env, write: (text) => process.stdout.write(text) });
  run.then((code) => process.exit(code), () => process.exit(1));
}

export type { Outcome };
