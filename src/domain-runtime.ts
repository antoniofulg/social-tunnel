import { isRefusedAddress } from "./address-guard";
import { hashBytes } from "./domain-policy";
import { readDomainLocal, writeDomainLocal, type ManagedEnrollment } from "./domain-enrollment";
import { createProofOutbox } from "./domain-proof-outbox";
import { domainDigest, domainUInt, operationIdFormat, proofHost, wireObject, type DomainClient } from "./domain-wire";
import { normalizeManagedDomain, parseDomainRevision, parseManagedDomainSnapshot, type ManagedDomainSnapshot } from "./managed-domains";
import { sanitize, type Log } from "./log";
import { createManagedProxy, type Dialer } from "./proxy";
import type { ProxyPublicationReceipt } from "./domain-publisher";
import type { TunnelState } from "./state";

export interface DomainRevision { revision: number; domains: readonly string[] }
export type DomainPhase = "claimed" | "activating" | "publishing" | "published";
export interface DomainPending {
  operationId: string;
  operation: "add" | "remove" | "recovery" | "route";
  host: string | null;
  phase: DomainPhase | "unconfirmed";
  pendingMayGoDirect: boolean;
  idleOnly?: true;
}
export interface DomainView {
  state: "setup_required" | "ready" | "pending" | "activation_unknown" | "recovery_required" | "applied";
  active: DomainRevision | null;
  pending: DomainPending | null;
  queueBase?: DomainRevision;
  completedOperationId?: string;
}
interface ArchivedOperation { operationId: string; revision: number; disposition: "cancelled" | "recovery_required" | "applied" | "reconciled" }
interface AuthorityView {
  state: "ready" | "pending" | "activation_unknown" | "recovery_required";
  active: ManagedDomainSnapshot | null;
  activeForMs: number;
  homeMatcher: { revision: number; domainsDigest: string; forMs: number } | null;
  queueBase: DomainRevision | null;
  idleOnly: boolean;
  // The server has several home slots.
  fleet: boolean;
  // The proven list while no browser proof is current, so a Mac that was away can catch up.
  sync: ManagedDomainSnapshot | null;
  pending: unknown;
  history: ArchivedOperation[];
}
export const SETUP_REQUIRED: DomainView = Object.freeze({ state: "setup_required", active: null, pending: null });
export const UNKNOWN_DOMAINS: DomainView = Object.freeze({ state: "activation_unknown", active: null, pending: null });
const DOMAIN_STATE_MS = 6500;
const POLL_MS = 3500;

function phase(value: unknown): value is DomainPhase {
  return value === "claimed" || value === "activating" || value === "publishing" || value === "published";
}

export function pendingDomains(value: unknown): DomainPending | null {
  const o = wireObject(value);
  if (!o || !operationIdFormat(o.operationId) || !phase(o.phase)) return null;
  const intent = wireObject(o.intent);
  const kind = intent?.kind ?? o.operation;
  if (kind !== "add" && kind !== "remove" && kind !== "recovery" && kind !== "route") return null;
  const hostless = kind === "recovery" || kind === "route";
  const host = hostless ? null : normalizeManagedDomain(wireObject(intent?.proposal)?.host ?? o.host);
  if (!hostless && host === null) return null;
  return { operationId: o.operationId, operation: kind, host, phase: o.phase, pendingMayGoDirect: kind === "add" };
}

export function parseAuthorityView(value: unknown, enrollment: ManagedEnrollment): AuthorityView | null {
  const o = wireObject(value);
  if (!o || o.epoch !== enrollment.epoch || o.proxyGeneration !== enrollment.proxyGeneration ||
      !domainUInt(o.lastRevision) || !Array.isArray(o.history) || o.history.length > 32 ||
      (o.state !== "ready" && o.state !== "pending" && o.state !== "activation_unknown" && o.state !== "recovery_required")) return null;
  const active = o.active === null ? null : parseDomainRevision(o.active);
  if (!domainUInt(o.activeForMs) || o.activeForMs > 10000 || (active !== null) !== (o.activeForMs > 0)) return null;
  if ((o.active !== null && (!active || active.revision !== o.lastRevision)) || (o.pending !== null && !pendingDomains(o.pending))) return null;
  const idleOnly = o.idleOnly === true;
  if (o.idleOnly !== undefined && !idleOnly) return null;
  const queueBase = o.queueBase === undefined ? null : parseDomainRevision(o.queueBase);
  if (o.queueBase !== undefined && (!idleOnly || !queueBase || queueBase.revision !== o.lastRevision || active || o.pending !== null ||
      o.state !== "activation_unknown" || o.homeMatcher !== undefined)) return null;
  const fleet = o.fleet === true;
  if (o.fleet !== undefined && !fleet) return null;
  const sync = o.sync === undefined ? null : parseDomainRevision(o.sync);
  if (o.sync !== undefined && (!fleet || !sync || sync.revision !== o.lastRevision || active)) return null;
  let homeMatcher: AuthorityView["homeMatcher"] = null;
  if (o.homeMatcher !== undefined) {
    const match = wireObject(o.homeMatcher);
    if (!match || Object.keys(match).length !== 3 || match.revision !== o.lastRevision || !domainDigest(match.domainsDigest) ||
        !domainUInt(match.forMs) || match.forMs === 0 || match.forMs > 10000 || o.state === "recovery_required") return null;
    homeMatcher = { revision: o.lastRevision, domainsDigest: match.domainsDigest, forMs: match.forMs };
  }
  const history: ArchivedOperation[] = [];
  for (const raw of o.history) {
    const h = wireObject(raw);
    if (!h || !operationIdFormat(h.operationId) || !domainUInt(h.revision) ||
        (h.disposition !== "cancelled" && h.disposition !== "recovery_required" && h.disposition !== "applied" && h.disposition !== "reconciled")) return null;
    history.push({ operationId: h.operationId, revision: h.revision, disposition: h.disposition });
  }
  return { state: o.state, active, activeForMs: o.activeForMs, homeMatcher,
    queueBase: queueBase && revision(queueBase), idleOnly, fleet, sync, pending: o.pending, history };
}

const digest = (snapshot: DomainRevision) => hashBytes(JSON.stringify(snapshot.domains));
const revision = (snapshot: DomainRevision): DomainRevision => ({ revision: snapshot.revision, domains: snapshot.domains });

export function readActiveHome(enrollment: ManagedEnrollment, pid: number | null, now = Date.now()): DomainRevision | null {
  if (pid === null) return null;
  try {
    const o = wireObject(readDomainLocal(enrollment, "state"));
    if (!o || o.version !== 1 || o.binding !== enrollment.binding || o.enrollment !== enrollment.enrollment ||
        o.epoch !== enrollment.epoch || o.generation !== enrollment.proxyGeneration || o.pid !== pid ||
        !domainUInt(o.at) || !domainUInt(o.expiresAt) || o.at > now || o.expiresAt <= now ||
        o.expiresAt - o.at > DOMAIN_STATE_MS) return null;
    const active = parseDomainRevision(o.active);
    return active ? revision(active) : null;
  } catch { return null; }
}

export function matchingActive(value: AuthorityView, local: DomainRevision | null, elapsed = 0): DomainRevision | null {
  const active = value.active;
  return active && local && elapsed < value.activeForMs && active.revision === local.revision &&
    digest(active) === digest(local) ? revision(active) : null;
}

interface Grant {
  id: string;
  next: ManagedDomainSnapshot;
  descriptor: DomainPending;
  digest: string;
}

function grant(value: unknown, current: ManagedDomainSnapshot, enrollment: ManagedEnrollment): Grant | null {
  const operation = wireObject(value);
  const wanted = pendingDomains(value);
  const target = wireObject(operation?.target);
  const policy = wireObject(target?.policy);
  const intent = wireObject(operation?.intent);
  const next = target && policy && parseDomainRevision({ revision: policy.revision, domains: target.domains });
  if (!operation || !wanted || !target || !policy || !intent || !next || operation.proxyGeneration !== enrollment.proxyGeneration ||
      policy.epoch !== enrollment.epoch || !domainUInt(operation.expectedRevision) || !domainDigest(target.domainsDigest) ||
      !wanted.operationId.startsWith(`${enrollment.epoch}.${operation.expectedRevision}.`) ||
      next.revision <= current.revision || digest(next) !== target.domainsDigest) return null;
  if (wanted.operation === "recovery") {
    const from = wireObject(operation.homePreimage);
    if (!from || from.revision !== current.revision || from.domainsDigest !== digest(current) ||
        from.generation !== enrollment.proxyGeneration || !next.domains.every(current.allows)) return null;
  } else if (wanted.operation === "route") {
    // A new failover order. It may never carry a change to the list.
    if (operation.expectedRevision !== current.revision || digest(next) !== digest(current)) return null;
  } else {
    const proposal = wireObject(intent.proposal);
    if (!proposal || !wanted.host || proposal.operationId !== wanted.operationId || proposal.expectedRevision !== current.revision ||
        operation.expectedRevision !== current.revision) return null;
    const before = current.domains;
    const present = before.includes(wanted.host);
    if ((wanted.operation === "add" && present) || (wanted.operation === "remove" && !present)) return null;
    const projection = wanted.operation === "add" ? [...before, wanted.host].sort() : before.filter((d) => d !== wanted.host);
    if (next.domains.length !== projection.length || !next.domains.every((d, i) => d === projection[i])) return null;
  }
  return { id: wanted.operationId, next, descriptor: wanted, digest: target.domainsDigest };
}

// The change this Mac already made, if that is the pending one. A lost receipt is then sent again.
function alreadyApplied(value: unknown, current: ManagedDomainSnapshot, enrollment: ManagedEnrollment): string | null {
  const operation = wireObject(value);
  const target = wireObject(operation?.target);
  const policy = wireObject(target?.policy);
  return operation && target && policy && typeof operation.operationId === "string" && operation.proxyGeneration === enrollment.proxyGeneration &&
    policy.epoch === enrollment.epoch && policy.revision === current.revision && target.domainsDigest === digest(current) ? operation.operationId : null;
}

function openRuntime(enrollment: ManagedEnrollment): { active: ManagedDomainSnapshot; interrupted: boolean; intended: number } {
  const raw = readDomainLocal(enrollment, "journal");
  if (raw === undefined) return { active: enrollment.baseline, interrupted: false, intended: 0 };
  const s = wireObject(raw);
  if (!s || s.version !== 1 || s.binding !== enrollment.binding || s.enrollment !== enrollment.enrollment || !domainUInt(s.epoch) ||
      s.epoch > enrollment.epoch) throw new Error("invalid managed runtime journal");
  const active = parseDomainRevision(s.active);
  if (!active || active.revision < enrollment.baseline.revision) throw new Error("invalid managed runtime revision");
  if (s.applying === null) return { active, interrupted: false, intended: 0 };
  const desired = parseDomainRevision(s.applying);
  if (!desired || desired.revision <= active.revision) throw new Error("invalid managed runtime intent");
  // An interrupted apply cannot reopen a possible removal or grant an uncertain addition.
  const conservative = parseManagedDomainSnapshot(active.revision, active.domains.filter(desired.allows));
  if (!conservative.ok) throw new Error("invalid managed recovery projection");
  return { active: conservative.snapshot, interrupted: true, intended: desired.revision };
}

interface ManagedRunOptions {
  client: DomainClient;
  enrollment: ManagedEnrollment;
  resolve(host: string, signal: AbortSignal): Promise<string[]>;
  dial: Dialer;
  pollMs?: number;
  log?: Log;
  // A clock that only moves forward; the wall clock can be set back or jump ahead.
  now?: () => number;
}

// A few failures in a row, and recent: what failed yesterday says nothing about now.
const FAILING_AFTER = 5;
const FAILING_FOR_MS = 10 * 60_000;
// How often, and for how long, a failing run tries its failing sites itself.
const RETRY_MS = 30_000;
const RETRY_TIMEOUT_MS = 5_000;
const MAX_FAILING_SITES = 8;

export function createManagedRun(options: ManagedRunOptions) {
  const { client, enrollment } = options;
  const boot = openRuntime(enrollment);
  let active = boot.active;
  let interrupted = boot.interrupted;
  let intended = boot.intended;
  // The new list is in use but could not be saved. Traffic stays closed until it is.
  let unsaved = false;
  let fleet = false;
  let allow = false;
  let matcherUntil = 0;
  let connected = false;
  let incarnation = 0;
  let stopping = false;
  let settling = false;
  let busy: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let failedAt = 0;
  let failingSince = "";
  // The sites of the current run of failures, the latest last.
  const failingSites = new Map<string, { error: string; at: number }>();
  let retriedAt = 0;
  let retry: { stop: AbortController; done: Promise<void> } | undefined;
  const now = options.now ?? (() => performance.now());
  let acknowledged: { receipt: ProxyPublicationReceipt; incarnation: number } | undefined;
  const canaries = createProofOutbox((proof) => client.attest(proof));
  const bound = { version: 1, binding: enrollment.binding, enrollment: enrollment.enrollment, epoch: enrollment.epoch } as const;
  const sameConnection = (id: number) => connected && !stopping && incarnation === id;
  function recordLive(snapshot: DomainRevision | null, remainingMs = 0) {
    const at = Date.now();
    writeDomainLocal(enrollment, "state", {
      ...bound, generation: enrollment.proxyGeneration, pid: process.pid, at,
      expiresAt: at + Math.max(0, Math.floor(Math.min(DOMAIN_STATE_MS, remainingMs))), active: snapshot,
    });
  }
  const recordJournal = (snapshot: DomainRevision, applying: DomainRevision | null) => writeDomainLocal(enrollment, "journal", {
    ...bound, active: revision(snapshot), applying: applying && revision(applying),
  });

  const proxy = createManagedProxy({
    resolve: options.resolve, dial: options.dial,
    trafficReady: () => !stopping && (allow || performance.now() < matcherUntil),
    log: (entry) => {
      const { status, host } = entry;
      if (status === 200) failures = 0;
      else if (status === 502 || status === 504) {
        if (now() - failedAt >= FAILING_FOR_MS) failures = 0;
        failedAt = now();
        if (failures++ === 0) {
          failingSince = new Date().toISOString();
          failingSites.clear();
          retriedAt = failedAt;
        }
        failingSites.delete(host ?? "");
        failingSites.set(host ?? "", { error: sanitize(entry.error ?? (status === 504 ? "timeout" : "unknown")).slice(0, 100), at: failedAt });
        if (failingSites.size > MAX_FAILING_SITES) failingSites.delete(failingSites.keys().next().value!);
        options.log?.("proxy request", entry);
      }
      if (status !== 403 || !proofHost(host) || !connected || stopping || settling || (fleet && unsaved)) return;
      canaries.observe({ enrollment: enrollment.enrollment, epoch: enrollment.epoch, generation: enrollment.proxyGeneration,
        revision: active.revision, domainsDigest: digest(active), host });
    },
  }, active);

  async function poll(id: number) {
    const started = performance.now();
    const raw = await client.inspect();
    if (!sameConnection(id)) return;
    const view = raw.ok ? parseAuthorityView(raw.value, enrollment) : null;
    if (view) fleet = !!view.fleet;
    if (fleet && unsaved) {
      recordJournal(active, null);
      unsaved = interrupted = false;
      intended = 0;
    }
    const pending = pendingDomains(view?.pending);
    const elapsed = performance.now() - started;
    const live = !interrupted && view && (!pending || pending.phase === "claimed") ? matchingActive(view, active, elapsed) : null;
    recordLive(live, live && view ? view.activeForMs - elapsed : 0);
    const matcher = view?.homeMatcher;
    matcherUntil = !interrupted && (!pending || pending.phase === "claimed") && matcher &&
      matcher.revision === active.revision && matcher.domainsDigest === digest(active) ? started + matcher.forMs : 0;
    if (live) allow = true;
    if (!view) return;
    if (view.fleet) {
      const proven = view.active ?? view.sync;
      if (proven && proven.revision > active.revision && proven.revision >= intended) {
        // Another Mac carried changes while this one was away. The server's proven list replaces this
        // copy whole; the proxy's own :443 and address checks still apply to every name on it.
        allow = false;
        matcherUntil = 0;
        await apply(proven);
        return;
      }
    }
    if (!pending) { acknowledged = undefined; return; }
    if (pending.phase === "activating" || pending.phase === "publishing" || (pending.phase === "published" && view.fleet)) {
      const receipt = acknowledged?.incarnation === id ? acknowledged.receipt : undefined;
      if (receipt?.operationId === pending.operationId) {
        // Once published only the browser proof is missing.
        if (pending.phase !== "published") await client.receipt(receipt);
        return;
      }
      const done = view.fleet && !interrupted && pending.phase !== "published" ? alreadyApplied(view.pending, active, enrollment) : null;
      if (done) { await acknowledge(id, { id: done, digest: digest(active) }); return; }
      // Begun by another Mac, or by this one before a reconnect: make the same checked change here.
      const followed = view.fleet && !interrupted ? grant(view.pending, active, enrollment) : null;
      if (followed && await apply(followed.next) && pending.phase !== "published") await acknowledge(id, followed);
      return;
    }
    if (pending.phase !== "claimed" || (pending.operation !== "recovery" && !live)) return;
    const intent = grant(view.pending, active, enrollment);
    if (!intent) return;
    const issued = await client.begin(intent.id);
    if (!sameConnection(id) || !issued.ok) return;
    const granted = grant(issued.value, active, enrollment);
    if (!granted || granted.id !== intent.id || granted.descriptor.phase !== "activating" ||
        granted.digest !== intent.digest || granted.next.revision !== intent.next.revision ||
        granted.descriptor.host !== intent.descriptor.host || granted.descriptor.operation !== intent.descriptor.operation) return;
    if (await apply(granted.next)) await acknowledge(id, granted);
  }

  async function apply(next: ManagedDomainSnapshot): Promise<boolean> {
    settling = true;
    try {
      recordLive(null);
      recordJournal(active, next);
      // Like every request to a removed site, the run's own try there ends before the change counts.
      retry?.stop.abort();
      const ack = await proxy.activate(active.revision, next);
      await retry?.done;
      if (!ack.ok) throw new Error("activation conflict");
      active = ack.snapshot;
      unsaved = true;
      recordJournal(active, null);
      unsaved = false;
      interrupted = false;
      intended = 0;
      return true;
    } catch {
      interrupted = true;
      intended = next.revision;
      allow = false;
      return false;
    } finally { settling = false; }
  }

  async function acknowledge(id: number, { id: operationId, digest: domainsDigest }: Pick<Grant, "id" | "digest">) {
    if (!sameConnection(id)) return;
    acknowledged = { incarnation: id, receipt: { enrollment: enrollment.enrollment, epoch: enrollment.epoch,
      operationId, revision: active.revision, domainsDigest, proxyGeneration: enrollment.proxyGeneration } };
    await client.receipt(acknowledged.receipt);
  }

  function failing() {
    const sites = [...failingSites].map(([host, { error }]) => ({ host, error }));
    const last = sites.at(-1);
    return last && failures >= FAILING_AFTER && now() - failedAt < FAILING_FOR_MS ? { since: failingSince, ...last, sites } : null;
  }

  // A site can come back while nobody asks for it. This run then finds out by itself, so it is not
  // blamed for a failure that is over. A try that fails changes nothing.
  async function reaches(host: string, signal: AbortSignal): Promise<boolean> {
    const open = () => !signal.aborted && !settling && active.allows(host);
    if (!open()) return false;
    const address = (await options.resolve(host, signal)).find((a) => !isRefusedAddress(a));
    if (address === undefined || !open()) return false;
    const socket = await options.dial(address, 443, signal);
    const closed = socket.closed ? undefined : new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.on("error", () => {});
    socket.destroy();
    await closed;
    return open();
  }

  function retryFailing() {
    const found = failing();
    if (!found || retry || settling || !(allow || performance.now() < matcherUntil) || now() - retriedAt < RETRY_MS) return;
    retriedAt = now();
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), RETRY_TIMEOUT_MS);
    const startedAt = retriedAt;
    const done = Promise.all(found.sites.map(async ({ host }) => {
      const reached = await reaches(host, stop.signal).catch(() => false);
      // Unless a request failed there again meanwhile.
      if (reached && (failingSites.get(host)?.at ?? startedAt) < startedAt) failingSites.delete(host);
    })).then(() => {
      clearTimeout(timer);
      retry = undefined;
      if (failingSites.size === 0) failures = 0;
    });
    retry = { stop, done };
  }

  function kick() {
    if (busy || !connected || stopping) return;
    retryFailing();
    busy = poll(incarnation).catch(() => {
      matcherUntil = 0;
      try { recordLive(null); } catch {}
    }).finally(() => {
      busy = undefined;
      if (connected && !stopping) timer = setTimeout(kick, options.pollMs ?? POLL_MS);
    });
  }

  return {
    handle: proxy.handle,
    failing,
    onState(state: TunnelState) {
      matcherUntil = 0;
      if (state === "connected" && !stopping) {
        connected = true;
        failures = 0;
        incarnation++;
        kick();
      } else {
        connected = false;
        allow = false;
        retry?.stop.abort();
        clearTimeout(timer);
        acknowledged = undefined;
        canaries.clear();
        try { recordLive(null); } catch {}
      }
    },
    async stop() {
      stopping = true;
      connected = false;
      clearTimeout(timer);
      retry?.stop.abort();
      canaries.clear();
      await Promise.all([busy, retry?.done, canaries.settled()]);
      try { recordLive(null); } catch {}
    },
  };
}
