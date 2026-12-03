import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import { Client } from "ssh2";
import type { Config } from "./config";
import { DEFAULTS } from "./defaults";
import type { Log } from "./log";
import { writeState, type State, type TunnelState } from "./state";

export type ConnectFailure = "host_key_mismatch" | "auth_failed" | "unreachable";

export class ConnectError extends Error {
  constructor(
    readonly kind: ConnectFailure,
    detail: string,
  ) {
    super(detail);
  }
}

export interface SshTarget {
  host: string;
  port: number;
  user: string;
  hostKey: string;
  key: Buffer;
}

export interface ConnectOptions {
  keepaliveIntervalMs?: number;
  keepaliveCountMax?: number;
  readyTimeoutMs?: number;
  onBanner?: (text: string) => void;
}

// OpenSSH-style fingerprint of a raw host key blob (plan door 8).
export function fingerprint(hostKey: Buffer): string {
  return "SHA256:" + createHash("sha256").update(hostKey).digest("base64").replace(/=+$/, "");
}

// The one way this program opens an SSH connection; `run` and `doctor` both go through it, so the
// host key is pinned on every path. A key that does not match ends the handshake before any
// authentication request is sent.
export function connectSsh(target: SshTarget, options: ConnectOptions = {}): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let mismatch = false;
    let settled = false;
    const failed = (err?: Error & { level?: string }) => {
      if (settled) return;
      settled = true;
      client.destroy();
      const kind = mismatch
        ? "host_key_mismatch"
        : err?.level === "client-authentication"
          ? "auth_failed"
          : "unreachable";
      reject(new ConnectError(kind, err?.message ?? "connection closed"));
    };
    client.on("error", failed);
    client.once("close", () => failed());
    client.on("banner", (text) => options.onBanner?.(text));
    client.once("ready", () => {
      settled = true;
      resolve(client);
    });
    try {
      client.connect({
        host: target.host,
        port: target.port,
        username: target.user,
        privateKey: target.key,
        hostVerifier: (key: Buffer) => {
          mismatch = fingerprint(key) !== target.hostKey;
          return !mismatch;
        },
        keepaliveInterval: options.keepaliveIntervalMs ?? DEFAULTS.keepaliveIntervalMs,
        keepaliveCountMax: options.keepaliveCountMax ?? DEFAULTS.keepaliveCountMax,
        readyTimeout: options.readyTimeoutMs ?? DEFAULTS.connectTimeoutMs,
      });
    } catch {
      // ssh2 throws when it cannot use the key. Its message is dropped: nothing about the key is echoed.
      settled = true;
      reject(new ConnectError("auth_failed", "the SSH client could not use the private key"));
    }
  });
}

export function retryDelay(failures: number, backoffMs: readonly number[] = DEFAULTS.backoffMs): number {
  return backoffMs[Math.min(failures, backoffMs.length - 1)]!;
}

// Only the forward this tunnel asked for may reach the proxy (criterion 48). ssh2 drops forwards
// it did not register; this check does not depend on that.
export function isExpectedForward(info: { destIP: string; destPort: number }, remotePort: number): boolean {
  return info.destIP === "127.0.0.1" && info.destPort === remotePort;
}

export interface TunnelOptions extends ConnectOptions {
  config: Config;
  key: Buffer;
  statePath: string;
  // Receives each forwarded channel that names the expected forward.
  handle: (stream: Duplex) => void;
  log?: Log;
  onState?: (state: State) => void;
  // Retry timer; returns a cancel function. Tests replace it to read the delay.
  schedule?: (fn: () => void, ms: number) => () => void;
  heartbeatMs?: number;
  // Since when the latest requests all fail, or null.
  failing?: () => { since: string; host: string; error: string } | null;
  // Called on every heartbeat, after state.json is rewritten.
  onHeartbeat?: () => void;
  backoffMs?: readonly number[];
  blockedRetryMs?: number;
  stopWaitMs?: number;
}

export interface Tunnel {
  // `monitor` ends the tunnel because this Mac changed mode; the process itself stays up.
  stop: (as?: "stopped" | "monitor") => Promise<void>;
  // Settles when the tunnel has ended for good: stopped, or blocked by a host key mismatch.
  done: Promise<{ state: TunnelState; reason: string | null }>;
}

// Holds the reverse forward open, reconnecting with backoff, and records every state change.
export function startTunnel(options: TunnelOptions): Tunnel {
  const { config, log } = options;
  const { remotePort } = config;
  const schedule =
    options.schedule ??
    ((fn, ms) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    });

  let current: State;
  let client: Client | undefined;
  let failures = 0;
  let attempts = 0;
  let stopping = false;
  let cancelRetry = () => {};
  let finish!: (end: { state: TunnelState; reason: string | null }) => void;
  const done = new Promise<{ state: TunnelState; reason: string | null }>((resolve) => (finish = resolve));

  const persist = () => {
    try {
      writeState(options.statePath, current);
    } catch {
      log?.("could not write the state file");
    }
  };
  const set = (state: TunnelState, reason: string | null = null, retryInMs?: number) => {
    const now = Date.now();
    const stamp = new Date(now).toISOString();
    // `since` is when this state and reason began: a retry that lands in them again keeps it.
    const same = current?.state === state && current.reason === reason;
    current = {
      version: 1,
      pid: process.pid,
      state,
      reason,
      since: same ? current.since : stamp,
      retryAt: retryInMs === undefined ? null : new Date(now + retryInMs).toISOString(),
      server: { host: config.server.host, port: config.server.port },
      remotePort,
      ...(options.failing && { failing: options.failing() }),
      updatedAt: stamp,
    };
    persist();
    log?.("tunnel state", { state, reason, retryAt: current.retryAt });
    options.onState?.(current);
  };
  const heartbeat = setInterval(() => {
    current = { ...current, ...(options.failing && { failing: options.failing() }), updatedAt: new Date().toISOString() };
    persist();
    options.onHeartbeat?.();
  }, options.heartbeatMs ?? DEFAULTS.heartbeatMs);
  const end = () => {
    clearInterval(heartbeat);
    finish({ state: current.state, reason: current.reason });
  };

  // `blocked` stays the visible state while the forward is retried, so `status` keeps answering
  // "port blocked" instead of flapping.
  const retry = (state: TunnelState, reason: string, ms: number) => {
    set(state, reason, ms);
    cancelRetry = schedule(() => void attempt(state === "blocked"), ms);
  };

  async function attempt(quiet: boolean) {
    if (stopping) return;
    if (!quiet) set(attempts === 0 ? "connecting" : "reconnecting");
    attempts++;

    let c: Client;
    try {
      c = await connectSsh(
        { ...config.server, key: options.key },
        { ...options, onBanner: (text) => log?.("server banner", { text }) },
      );
    } catch (err) {
      if (stopping) return;
      const kind = err instanceof ConnectError ? err.kind : "unreachable";
      log?.("connection failed", { reason: kind, detail: err instanceof Error ? err.message : undefined });
      if (kind === "host_key_mismatch") {
        // Never retried: a changed host key needs a person to look at it. The tunnel is over, so a
        // later stop() must not replace this state: `status` keeps reporting it (criterion 33).
        set("blocked", "host_key_mismatch");
        stopping = true;
        return end();
      }
      return retry("disconnected", kind === "auth_failed" ? "auth_failed" : "connection_lost", retryDelay(failures++, options.backoffMs));
    }
    if (stopping) return void c.end();
    client = c;
    // Authenticated: the server is back, so the next loss starts the backoff at 1 s (criterion 86).
    failures = 0;

    c.on("tcp connection", (info, accept, reject) => {
      if (!isExpectedForward(info, remotePort)) {
        log?.("rejected a forwarded connection for an unexpected address");
        return reject();
      }
      options.handle(accept());
    });
    c.once("close", () => {
      if (client !== c) return;
      client = undefined;
      if (!stopping) retry("disconnected", "connection_lost", retryDelay(failures++, options.backoffMs));
    });
    c.forwardIn("127.0.0.1", remotePort, (err) => {
      if (client !== c) return;
      if (err) {
        client = undefined;
        c.end();
        return retry("blocked", "port_blocked", options.blockedRetryMs ?? DEFAULTS.blockedRetryMs);
      }
      set("connected");
    });
  }

  const stop = async (as: "stopped" | "monitor" = "stopped") => {
    if (stopping) return;
    stopping = true;
    cancelRetry();
    const c = client;
    client = undefined;
    if (c) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, options.stopWaitMs ?? DEFAULTS.stopWaitMs);
        const cancelled = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          c.unforwardIn("127.0.0.1", remotePort, cancelled);
        } catch {
          cancelled();
        }
      });
      c.end();
    }
    set(as);
    end();
  };

  void attempt(false);
  return { stop, done };
}
