#!/usr/bin/env bun
import { lookup } from "node:dns/promises";
import { readFileSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import pkg from "../package.json" with { type: "json" };
import { loadConfig, loadKey, resolveConfigPath } from "./config";
import { DEFAULTS, EXIT } from "./defaults";
import { runDoctor } from "./doctor";
import { domainAction, type DomainAction } from "./domain-cli";
import { deviceAction, deviceFailure, fleetStatus, parseTtl, queryFleet, type DeviceAction } from "./device-cli";
import { deviceMode, deviceRole, INVITE_TTL, type DeviceMode } from "./device-protocol";
import { captureDomainSelection, managedKeyFingerprint, readDomainEnrollment, readDomainRole } from "./domain-enrollment";
import { dialManagedAddress, resolveManagedHost } from "./domain-network";
import { createManagedRun, readActiveHome, SETUP_REQUIRED, UNKNOWN_DOMAINS } from "./domain-runtime";
import { domainDigest, domainRoleClient } from "./domain-wire";
import { joinServer } from "./join";
import { leaveServer, leaving } from "./leave";
import { createLogger, sanitize } from "./log";
import { readMode, writeMode } from "./mode";
import { startPresence } from "./presence";
import { createProxy, type Dialer, type Resolver } from "./proxy";
import { claimRun, lockPath, pidAlive, readState, refreshRun, releaseRun, statePath, writeState, type State } from "./state";
import { evaluateStatus, isLiveRun } from "./status";
import { startTunnel, type Tunnel } from "./tunnel";

// Everything the CLI touches outside its own process. Tests replace entries; production uses REAL_IO.
export interface Io {
  env: Record<string, string | undefined>;
  platform: string;
  homedir: () => string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readFile: (path: string | number) => Buffer;
  stat: (path: string) => { mode: number };
  resolve: Resolver;
  dial: Dialer;
  onSignal: (stop: () => void) => void;
  // Tests shorten doctor's network timeout; production leaves it at the default.
  connectTimeoutMs?: number;
  // Tests shorten run's heartbeat and the stale threshold; production leaves them at the defaults.
  heartbeatMs?: number;
  staleMs?: number;
  managedResolve?: (host: string, signal: AbortSignal) => Promise<string[]>;
  managedDial?: Dialer;
  managedPollMs?: number;
  // Tests shorten how often run re-reads the mode, reports presence, and how long mode waits for run.
  modePollMs?: number;
  presenceMs?: number;
  modeWaitMs?: number;
}

const USAGE = `usage: social-tunnel <command> [options]

commands:
  run       hold the tunnel open until SIGINT or SIGTERM
  status    report this Mac; with --json, its peers and the active route too
  doctor    check every hop and name the broken one
  domains list | add <host> | remove <host> | retry <operation-id>
  devices list | invite --name <name> --role <primary|fallback> [--ttl <duration>]
          | promote <device-id> | revoke <device-or-invite-id>
  leave     remove what join made on this Mac
  join --code <code> [--mode <active|monitor>]
  mode [--set <active|monitor>]

options:
  --config <path>   config file (default: $SOCIAL_TUNNEL_CONFIG, then the platform config dir)
  --json            print one JSON object on stdout
  --domain <host>   doctor only: also check that <host> is on the allowlist
  --expected-revision <uint>  required for domains add/remove
  --ttl <duration>  invite lifetime such as 15m, 1h (1m to 24h, default 15m)
  --code <code>     join only; without it, join reads $SOCIAL_TUNNEL_JOIN_CODE
  Native sidecar only: status --json --tray-scope; domains|devices --json --expected-enrollment <scope>.
  A changed enrollment refuses the scoped command with conflict (exit 10).
  --help, --version

exit codes:
  0 ok   1 internal   2 usage or refused input   10 down or not ready   11 port blocked
  12 domain refused   13 host key mismatch   14 lockdown failed
`;

const VERBS = ["run", "status", "doctor", "domains", "devices", "join", "leave", "mode"] as const;
type Verb = (typeof VERBS)[number];

// Which options each command takes. Anything else is a usage error, never ignored.
const VALUE_FLAGS: Record<string, readonly Verb[]> = {
  "--config": VERBS, "--domain": ["doctor"], "--expected-revision": ["domains"], "--expected-enrollment": ["domains", "devices"],
  "--name": ["devices"], "--role": ["devices"], "--ttl": ["devices"], "--code": ["join"], "--mode": ["join"], "--set": ["mode"],
};

interface Args {
  verb: Verb;
  json: boolean;
  config?: string;
  domain?: string;
  trayScope?: boolean;
  expectedEnrollment?: string;
  action?: DomainAction;
  device?: DeviceAction;
  code?: string;
  mode?: DeviceMode;
}

// Returns the parsed arguments, or "help" / "version", or null for anything unknown.
function parseArgs(argv: string[]): Args | "help" | "version" | null {
  let verb: Verb | undefined;
  let json = false;
  let trayScope = false;
  const values = new Map<string, string>();
  const operands: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--version") return "version";
    if (arg === "--json") json = true;
    else if (arg === "--tray-scope" && !trayScope) trayScope = true;
    else if (Object.hasOwn(VALUE_FLAGS, arg)) {
      const value = argv[++i];
      // An empty value is what an unset shell variable leaves behind; never fall back to another config.
      if (value === undefined || value === "") return null;
      if (values.has(arg) && arg !== "--config" && arg !== "--domain") return null;
      values.set(arg, value);
    } else if (!verb && (VERBS as readonly string[]).includes(arg)) verb = arg as Verb;
    else if ((verb === "domains" || verb === "devices") && !arg.startsWith("-") && operands.length < 2) operands.push(arg);
    else return null;
  }
  if (!verb || [...values.keys()].some((flag) => !VALUE_FLAGS[flag]!.includes(verb)) || (trayScope && (!json || verb !== "status"))) return null;
  const expectedEnrollment = values.get("--expected-enrollment");
  if (expectedEnrollment !== undefined && (!json || !domainDigest(expectedEnrollment))) return null;
  const args: Args = { verb, json, config: values.get("--config"), domain: values.get("--domain"), trayScope, expectedEnrollment };
  const [kind, subject] = operands;
  if (verb === "domains") {
    const expected = values.get("--expected-revision");
    if (kind === "list" && subject === undefined && expected === undefined) args.action = { kind };
    else if (kind === "retry" && subject && expected === undefined) args.action = { kind, id: subject };
    else if ((kind === "add" || kind === "remove") && subject) args.action = { kind, host: subject, expected };
    else return null;
  } else if (verb === "devices") {
    const name = values.get("--name"), role = values.get("--role"), ttl = values.get("--ttl");
    if (kind === "invite" && subject === undefined && name !== undefined && deviceRole(role)) {
      const ttlMs = ttl === undefined ? INVITE_TTL.defaultMs : parseTtl(ttl);
      if (ttlMs === null) return null;
      args.device = { kind, name, role, ttlMs };
    } else if (name !== undefined || role !== undefined || ttl !== undefined) return null;
    else if (kind === "list" && subject === undefined) args.device = { kind };
    else if ((kind === "promote" || kind === "revoke") && subject) args.device = { kind, id: subject };
    else return null;
  } else if (verb === "join" || verb === "mode") {
    const mode = values.get(verb === "join" ? "--mode" : "--set");
    if (mode !== undefined && !deviceMode(mode)) return null;
    args.mode = mode;
    args.code = values.get("--code");
  }
  return args;
}

export async function main(argv: string[], io: Io): Promise<number> {
  const args = parseArgs(argv);
  if (args === "help") {
    io.stdout(USAGE);
    return EXIT.ok;
  }
  if (args === "version") {
    io.stdout(`${pkg.version}\n`);
    return EXIT.ok;
  }
  if (!args) {
    io.stderr(USAGE);
    return EXIT.usage;
  }

  // File-supplied text (config keys and entries, state.json fields, paths) reaches the agent or app
  // that parses the object: string values get the same stripping as text output.
  const print = (value: unknown) =>
    io.stdout(JSON.stringify(value, (_key, v) => (typeof v === "string" ? sanitize(v) : v)) + "\n");
  const fail = (exit: number, code: string, message: string, field?: string, configPath?: string): number => {
    if (args.json) print({ ok: false, command: args.verb, configPath, error: { code, message, field } });
    else io.stderr(`error: ${sanitize(message)}\n`);
    return exit;
  };

  try {
    const configPath = resolveConfigPath(args.config, io.env, io.platform, io.homedir);

    if (args.verb === "doctor") {
      const { hops, exit } = await runDoctor(configPath, args.domain, io);
      if (args.json) print({ ok: exit === EXIT.ok, command: "doctor", configPath, hops });
      else {
        for (const h of hops) {
          const mark = h.skipped ? "skip" : h.ok ? "ok  " : "FAIL";
          io.stdout(`${mark} ${h.hop}: ${sanitize(h.detail)}\n`);
          if (h.fix) io.stdout(`     fix: ${sanitize(h.fix)}\n`);
        }
      }
      return exit;
    }

    if (args.verb === "join") {
      const code = args.code ?? io.env.SOCIAL_TUNNEL_JOIN_CODE;
      if (!code) return fail(EXIT.usage, "invalid_code", "join needs --code or $SOCIAL_TUNNEL_JOIN_CODE.", "code", configPath);
      const joined = await joinServer(code, configPath, { homedir: io.homedir, timeoutMs: io.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs, mode: args.mode });
      if (!joined.ok) return fail(joined.exit, joined.code, joined.message, undefined, configPath);
      // Joined is final from here: a hop that fails is reported, not rolled back.
      const { hops, exit } = await runDoctor(configPath, undefined, io, true);
      const { device, port, baseline } = joined.grant;
      if (args.json) {
        print({ ok: exit === EXIT.ok, command: "join", configPath, joined: true, device: { ...device, port }, server: joined.server,
          mode: readMode(configPath), domains: baseline.domains.length, revision: baseline.revision, doctor: { ok: exit === EXIT.ok, hops } });
      } else {
        io.stdout(`joined ${joined.server.host} as ${sanitize(device.name)} (${device.role}, port ${port})
`);
        for (const h of hops) if (!h.ok && !h.skipped) io.stdout(`FAIL ${h.hop}: ${sanitize(h.detail)}
     fix: ${sanitize(h.fix)}
`);
      }
      return exit;
    }

    if (args.verb === "leave") {
      const s = readState(statePath(configPath));
      if (s && isLiveRun(s, pidAlive, Date.now(), io.staleMs)) return fail(EXIT.usage, "running", "Quit the app or stop run first.", undefined, configPath);
      const result = leaveServer(configPath, io.homedir);
      if (result === "running") return fail(EXIT.usage, "running", "Quit the app or stop run first.", undefined, configPath);
      if (result === "joining") return fail(EXIT.usage, "running", "A join is running on this Mac. Wait for it to finish.", undefined, configPath);
      if (result === "not_joined") return fail(EXIT.usage, "not_joined", "This Mac was not set up with join.", undefined, configPath);
      if (result === "unsafe_directory") return fail(EXIT.usage, "unsafe_directory", "The enrollment directory holds files join did not make.", undefined, configPath);
      if (args.json) print({ ok: true, command: "leave", configPath });
      else io.stdout("left\n");
      return EXIT.ok;
    }

    if (args.verb === "mode") {
      const loaded = loadConfig(configPath, io.readFile, io.homedir);
      if (!loaded.ok) return fail(EXIT.usage, "config_invalid", loaded.message, loaded.field, configPath);
      if (args.mode) writeMode(configPath, args.mode);
      const mode = readMode(configPath);
      // A live run applies the mode itself. Without one nothing is forwarded, so monitor already holds.
      const live = () => {
        const s = readState(statePath(configPath));
        return s && isLiveRun(s, pidAlive, Date.now(), io.staleMs) ? s : null;
      };
      const applied = () => {
        const s = live();
        return s ? (s.state === "monitor") === (mode === "monitor") : mode === "monitor";
      };
      const deadline = Date.now() + (io.modeWaitMs ?? 6000);
      const running = live() !== null;
      while (args.mode && running && !applied() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      const done = applied();
      const exit = args.mode && running && !done ? EXIT.down : EXIT.ok;
      if (args.json) print({ ok: exit === EXIT.ok, command: "mode", configPath, mode, applied: done, running });
      else io.stdout(`mode: ${mode}${running ? (done ? "" : " (not applied yet)") : " (run is not started)"}
`);
      return exit;
    }

    const selection = args.trayScope || args.device || args.action ? captureDomainSelection(configPath, io.homedir) : null;
    if (args.expectedEnrollment !== undefined &&
        (!selection || selection.token !== args.expectedEnrollment || ((args.action ?? args.device)?.kind !== "list" && !selection.enrollment))) {
      return fail(EXIT.down, "conflict", "The selected managed enrollment changed.");
    }
    if (args.device) {
      const deny = ({ exit, code, message }: ReturnType<typeof deviceFailure>) => {
        if (args.json) print({ ok: false, command: "devices", action: args.device!.kind, error: { code, message } });
        else io.stderr(`error: ${message}\n`);
        return exit;
      };
      if (!selection?.enrollment) {
        const loaded = selection?.loaded ?? loadConfig(configPath, io.readFile, io.homedir);
        return loaded.ok ? deny(deviceFailure("setup_required")) : fail(EXIT.usage, "config_invalid", loaded.message, loaded.field, configPath);
      }
      const { server } = selection.loaded.config;
      const editor = readDomainRole(selection.enrollment, selection.loaded.config, "editor");
      if (!editor) return deny(deviceFailure("unavailable"));
      try {
        const result = await deviceAction(args.device, domainRoleClient("editor", editor, io.connectTimeoutMs, selection.current),
          server, selection.enrollment.enrollment);
        if (!result.ok) return deny(result);
        const { ok: _ok, ...body } = result;
        if (args.json) print({ ok: true, command: "devices", action: args.device.kind, ...("fleet" in body ? body.fleet : body) });
        else if ("fleet" in result) {
          for (const d of result.fleet.devices) {
            io.stdout(`${d.priority}. ${d.id}  ${d.state.padEnd(8)}${d.port}  ${sanitize(d.name)}${d.self ? " (this Mac)" : ""}\n`);
          }
          for (const n of result.fleet.invites) io.stdout(`invite ${n.id}  until ${n.expiresAt}  ${sanitize(n.name)}\n`);
          if (result.fleet.route.state === "pending") io.stdout("The new order is not published yet.\n");
        } else io.stdout(`Invite ${result.invite.id}. On the new Mac, before ${result.invite.expiresAt}, run:\n${result.joinCommand}\n`);
        return EXIT.ok;
      } finally { editor.key.fill(0); }
    }
    if (args.action) {
      const config = selection?.loaded.config;
      const enrollment = selection?.enrollment;
      const editor = config && enrollment ? readDomainRole(enrollment, config, "editor") : null;
      try {
        const client = editor && domainRoleClient("editor", editor, io.connectTimeoutMs, selection?.current);
        const result = await domainAction(args.action, enrollment, client, () => {
          if (!config || !enrollment) return null;
          const s = evaluateStatus(readState(statePath(configPath)), pidAlive, Date.now(), io.staleMs, config);
          return s.state === "connected" ? readActiveHome(enrollment, s.pid) : null;
        }, selection?.current);
        if (!result.ok) {
          if (args.json) print({ ok: false, command: "domains", error: result.error });
          else io.stderr(`error: ${result.error.message}\n`);
          return result.exit;
        }
        if (args.json) print({ ok: true, command: "domains", ...result.view });
        else {
          const { state, active, queueBase, pending } = result.view;
          io.stdout([state, ...(queueBase
            ? [`Configured revision ${queueBase.revision} (routing not confirmed)`, ...queueBase.domains]
            : active?.domains ?? []),
          // `list` only reads; a finished edit stays pending here until `retry` checks it.
          ...(pending?.host && state !== "recovery_required"
            ? [`pending: ${pending.operation} ${sanitize(pending.host)} (${pending.phase}). Check it with: social-tunnel domains retry ${pending.operationId}`]
            : [])].join("\n") + "\n");
        }
        return EXIT.ok;
      } finally { editor?.key.fill(0); }
    }
    // The path it resolved tells a tray app "not set up" (no file there) from a broken config.
    const loaded = selection?.loaded ?? loadConfig(configPath, io.readFile, io.homedir);
    if (!loaded.ok) return fail(EXIT.usage, "config_invalid", loaded.message, loaded.field, configPath);
    const config = loaded.config;
    const enrollment = selection ? selection.enrollment : readDomainEnrollment(configPath, config);

    if (args.verb === "status") {
      const view = evaluateStatus(readState(statePath(configPath)), pidAlive, Date.now(), DEFAULTS.staleMs, config);
      const { exit, ...fields } = view;
      const server = { host: config.server.host, port: config.server.port };
      if (args.json) {
        // user, hostKey, keyPath and allowlist are additive for the tray app (tray-app door 1);
        // the key path is shown, never the key.
        const active = enrollment && view.state === "connected" ? readActiveHome(enrollment, view.pid) : null;
        const managed = enrollment === undefined ? {} : { managedDomains:
          !enrollment ? SETUP_REQUIRED : active ? { state: "ready", active, pending: null } : UNKNOWN_DOMAINS,
        };
        const mode = readMode(configPath);
        // The tray polls this often and reads peers on its own slower cadence, so its call stays local.
        const editor = !args.trayScope && enrollment ? readDomainRole(enrollment, config, "editor") : null;
        let fleet: ReturnType<typeof fleetStatus>;
        try {
          fleet = fleetStatus(editor ? await queryFleet(domainRoleClient("editor", editor, io.connectTimeoutMs))
            : enrollment === null || (enrollment && !args.trayScope) ? deviceFailure("unavailable") : null, mode, config.remotePort);
        } finally { editor?.key.fill(0); }
        print({
          ok: exit === EXIT.ok,
          command: "status",
          configPath,
          ...fields,
          server: { ...server, user: config.server.user, hostKey: config.server.hostKey },
          remotePort: config.remotePort,
          domains: config.domains.length,
          keyPath: config.keyPath,
          allowlist: config.domains,
          ...(args.trayScope && selection?.current() ? { trayEnrollment: selection.token } : {}),
          ...managed,
          ...(args.trayScope ? { thisDevice: { port: config.remotePort, mode } } : fleet),
        });
      } else {
        io.stdout(
          `state: ${view.state}${view.reason ? ` (${sanitize(view.reason)})` : ""}\n` +
            (view.since ? `since: ${sanitize(view.since)}\n` : "") +
            (view.failing ? `latest requests fail since: ${view.failing.since} (${view.failing.host}: ${view.failing.error})\n` : "") +
            (view.retryAt ? `retry at: ${sanitize(view.retryAt)}\n` : "") +
            `server: ${server.host}:${server.port}\n` +
            `remote port: ${config.remotePort}\n` +
            `domains: ${config.domains.length}\n` +
            `mode: ${readMode(configPath)}\n`,
        );
      }
      return exit;
    }

    // A state that stopped being refreshed belongs to a dead run whose pid may have been reused.
    const prior = readState(statePath(configPath));
    if (prior && prior.pid !== process.pid && isLiveRun(prior, pidAlive, Date.now())) {
      // Also when that run serves another config in this directory: both would write one state.json.
      return fail(
        EXIT.usage,
        "already_running",
        `social-tunnel run (pid ${prior.pid}) already owns ${statePath(configPath)}; one run per config directory`,
      );
    }
    // Everything the run uses from disk, or the exit code of the refusal it printed.
    const readRunFiles = () => {
      const loaded = loadConfig(configPath, io.readFile, io.homedir);
      if (!loaded.ok) return fail(EXIT.usage, "config_invalid", loaded.message, loaded.field, configPath);
      const enrollment = readDomainEnrollment(configPath, loaded.config);
      const key = loadKey(loaded.config.keyPath, io, io.platform);
      if (!key.ok) return fail(EXIT.usage, key.code, key.message);
      if (enrollment === null || (enrollment && managedKeyFingerprint(key.key) !== enrollment.tunnelKey)) {
        return fail(EXIT.usage, "not_ready", "managed enrollment does not match this tunnel");
      }
      return { config: loaded.config, enrollment, key };
    };
    // A broken setup is refused before anything is written beside it.
    const before = readRunFiles();
    if (typeof before === "number") return before;
    before.key.key.fill(0);

    // The state.json check above cannot see a run that started a moment ago and has not written yet.
    const lock = lockPath(configPath);
    // A running holder refreshes its lock on every heartbeat, so only a dead pid or a lock left
    // unrefreshed past the stale threshold is taken over; state.json plays no part (criterion 93).
    const staleMs = io.staleMs ?? DEFAULTS.staleMs;
    // A lock is published only once its pid is written, so pid 0 (empty or corrupt) names no run.
    const holder = claimRun(lock, (pid, ageMs) => pid > 0 && pidAlive(pid) && ageMs <= staleMs);
    if (holder !== null) {
      // The app waits and retries on this code, which is right for both.
      return fail(
        EXIT.usage,
        "already_running",
        leaving(configPath, holder) ? "A leave is running on this Mac. Wait for it to finish."
          : `social-tunnel run (pid ${holder}) already owns ${lock}; one run per config directory`,
      );
    }
    let roleKey: Buffer | undefined;
    let editorKey: Buffer | undefined;
    let presence: ReturnType<typeof startPresence> | undefined;
    try {
      // Again, now that nothing else may remove them: a leave or a new join may have come in between.
      const files = readRunFiles();
      if (typeof files === "number") return files;
      const { config, enrollment, key } = files;
      const log = createLogger(io.stderr, args.json);
      const target = enrollment ? readDomainRole(enrollment, config, "proxy") : null;
      if (enrollment && !target) return fail(EXIT.usage, "not_ready", "managed proxy credential is unavailable");
      roleKey = target?.key;
      const managedClient = target && domainRoleClient("proxy", target, io.connectTimeoutMs);
      const modePollMs = io.modePollMs ?? 1000;
      let stopping = false;
      let tunnel: Tunnel | undefined;
      let wake = () => {};
      io.onSignal(() => {
        stopping = true;
        wake();
        void tunnel?.stop();
      });

      const editor = enrollment ? readDomainRole(enrollment, config, "editor") : null;
      if (editor) {
        editorKey = editor.key;
        presence = startPresence(domainRoleClient("editor", editor, io.connectTimeoutMs), () => readMode(configPath), log, io.presenceMs);
      }

      // Each turn holds one mode until it changes or the run ends.
      for (let first = true; ; first = false) {
        if (!first) presence?.kick();
        if (readMode(configPath) === "monitor") {
          log("monitor mode: no forward is requested");
          await holdMonitor();
          if (stopping) {
            if (args.json) print({ ok: true, command: "run", state: "stopped", reason: null });
            return EXIT.ok;
          }
          continue;
        }
        let managedRun: ReturnType<typeof createManagedRun> | undefined;
        if (enrollment && managedClient) {
          try {
            managedRun = createManagedRun({ enrollment, client: managedClient,
              resolve: io.managedResolve ?? resolveManagedHost, dial: io.managedDial ?? dialManagedAddress, pollMs: io.managedPollMs, log });
          } catch { return fail(EXIT.usage, "not_ready", "managed runtime cannot safely resume its journal"); }
        }
        let switched = false;
        const held = tunnel = startTunnel({
          config,
          key: key.key,
          statePath: statePath(configPath),
          handle: managedRun?.handle ?? createProxy({
            domains: config.domains,
            resolve: io.resolve,
            dial: io.dial,
            log: (entry) => log("proxy request", entry),
          }).handle,
          log,
          heartbeatMs: io.heartbeatMs,
          onState: managedRun && (({ state }) => managedRun.onState(state)),
          failing: managedRun && (() => managedRun.failing()),
          onHeartbeat: () => refreshRun(lock),
        });
        const watch = setInterval(() => {
          if (switched || stopping || readMode(configPath) !== "monitor") return;
          switched = true;
          void held.stop("monitor");
        }, modePollMs);
        let end: Awaited<Tunnel["done"]>;
        try { end = await held.done; } finally {
          clearInterval(watch);
          await managedRun?.stop();
        }
        tunnel = undefined;
        if (switched && !stopping) continue;
        // A stop that arrives while the mode is changing still leaves state.json saying stopped.
        if (end.state === "monitor") recordIdle("stopped");
        const exit = end.reason === "host_key_mismatch" ? EXIT.hostKeyMismatch : EXIT.ok;
        if (args.json) print({ ok: exit === EXIT.ok, command: "run", state: end.state === "monitor" ? "stopped" : end.state, reason: end.reason });
        return exit;
      }

      function recordIdle(state: "monitor" | "stopped", since = new Date().toISOString()) {
        const now: State = { version: 1, pid: process.pid, state, reason: null, since, retryAt: null,
          server: { host: config.server.host, port: config.server.port }, remotePort: config.remotePort, updatedAt: new Date().toISOString() };
        try { writeState(statePath(configPath), now); } catch { log("could not write the state file"); }
      }

      async function holdMonitor() {
        const since = new Date().toISOString();
        let recorded = -Infinity;
        while (!stopping && readMode(configPath) === "monitor") {
          if (performance.now() - recorded >= (io.heartbeatMs ?? DEFAULTS.heartbeatMs)) {
            recorded = performance.now();
            recordIdle("monitor", since);
            refreshRun(lock);
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, modePollMs);
            wake = () => { clearTimeout(timer); resolve(); };
          });
        }
        if (stopping) recordIdle("stopped");
      }
    } finally {
      await presence?.stop();
      roleKey?.fill(0);
      editorKey?.fill(0);
      releaseRun(lock);
    }
  } catch (err) {
    return fail(EXIT.internal, "internal", err instanceof Error ? err.message : "unexpected error");
  }
}

// The production dialer. A dial the caller gives up on closes its socket instead of leaving it
// connecting until the operating system's own timeout.
export const dial: Dialer = (address, port, signal) =>
  new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port });
    const giveUp = () => {
      socket.destroy();
      reject(new Error("dial abandoned"));
    };
    signal?.addEventListener("abort", giveUp, { once: true });
    socket.once("error", reject);
    socket.once("connect", () => {
      signal?.removeEventListener("abort", giveUp);
      resolve(socket);
    });
  });

if (import.meta.main) {
  const code = await main(process.argv.slice(2), {
    env: process.env,
    platform: process.platform,
    homedir: os.homedir,
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
    readFile: (path) => readFileSync(path),
    stat: (path) => statSync(path),
    resolve: async (host) => (await lookup(host, { all: true })).map((answer) => answer.address),
    dial,
    onSignal: (stop) => {
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    },
  });
  // Flush stdout before leaving: an agent reads the JSON object from a pipe.
  process.stdout.write("", () => process.exit(code));
}
