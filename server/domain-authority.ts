import { hashBytes, policyPorts, renderDomainPolicy } from "../src/domain-policy";
import {
  openDomainPublisher, provisionDomainPublisher, type PublisherOptions, type PublisherPrincipal,
  type PublisherOperation, type PublisherView, type VerifiedPublisherBaseline,
  type ProxyPreimage,
} from "../src/domain-publisher";
import { createDomainIngress, type RemoteOperation, type RoleIngress } from "./domain-ingress";
import { createDomainCohort, type BrowserCohortEvidence, type EnrolledBrowserRoster } from "./domain-observer";
import { createForwardFleet, type ForwardScope, type ForwardSlot } from "./forward-attestation";
import { randomBytes } from "node:crypto";
import { isDeviceVerb, type DeviceVerb } from "../src/domain-protocol";
import { domainTag } from "../src/domain-wire";

type Options = Omit<PublisherOptions<object>, "identify">;
type Target = PublisherView["lastProven"];
export type LiveProxyRevision = ProxyPreimage;

// Proxy activation uses the home snapshot, never the retained PAC selectors or
// the administrator's release list. Only one target list crosses the wire.
function proxyOperation(operation: PublisherOperation) {
  const { intent, target, ...scope } = operation;
  return {
    ...scope,
    intent: intent.kind === "recovery" ? { kind: intent.kind } : intent,
    target: { domains: target.domains, domainsDigest: target.domainsDigest,
      policy: { epoch: target.policy.epoch, revision: target.policy.revision } },
  };
}

export type DomainEnrollment = Options & {
  browserRoster: () => EnrolledBrowserRoster | null;
  forwardOwnership: () => number | null;
  forward: ForwardScope;
  // Absent for a single-Mac enrollment: the one slot is proxyPort and forwardOwnership.
  slots?: readonly ForwardSlot[];
  devices?: DeviceControl;
};

export interface FleetStatus {
  epoch: number;
  proxyGeneration: string;
  domains: { revision: number; domains: readonly string[] };
  ports: readonly number[];
  routePending: boolean;
  // The slot that carried the server browser's latest proof, while that proof still holds.
  provenSlot: string | null;
  slotState(slot: string): { responsive: boolean; attested: boolean };
}

// The device registry. It decides which slots are enrolled; the authority decides what is live.
export interface DeviceControl {
  enrolled(slot: string): boolean;
  order(): readonly string[];
  // Called for every attestation accepted from this slot.
  proved(slot: string): void;
  dispatch(identity: RoleIngress["identity"], verb: DeviceVerb, body: unknown, fleet: FleetStatus): unknown;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const unavailable = Object.freeze({ ok: false as const, code: "not_ready" as const });
const invalid = Object.freeze({ ok: false as const, code: "invalid_request" as const });

export function openDomainAuthority(enrollment: DomainEnrollment, now = () => performance.now()) {
  const { browserRoster, forwardOwnership, policy, proxyPort } = enrollment;
  const guarded = enrollment.currentIdleReservation !== undefined;
  const devices = enrollment.devices;
  const slots = enrollment.slots ?? [{ slot: "primary", port: proxyPort, ownership: forwardOwnership }];
  const fleet = slots.length > 1;
  const forward = createForwardFleet(enrollment.enrollment, slots, now, devices?.order);
  const bootstrap = Object.freeze({ ...enrollment.forward });
  let recoveryScope: ForwardScope | undefined;
  const observer = createDomainCohort(browserRoster, now);
  const admin = Object.freeze({});
  const identities = new WeakMap<object, PublisherPrincipal>();
  identities.set(admin, { role: "local_admin", enrollment: enrollment.enrollment });
  const options = { ...enrollment, identify: (session: object) => identities.get(session) ?? null };
  let proven: { epoch: number; revision: number; generation: string; bytes: string; evidence: BrowserCohortEvidence;
    slot: string | null; carrier: string | null } | undefined;
  let publisher: ReturnType<typeof openDomainPublisher<object>> | undefined;
  let closing = false;
  const view = () => publisher?.inspect(admin);
  const readLive = forward.current;
  const snapshotOf = (expected: Target) => ({ revision: expected.policy.revision, domainsDigest: expected.domainsDigest });
  const current = (expected: Target, proxyGeneration: string) => {
    const live = readLive({ epoch: expected.policy.epoch, generation: proxyGeneration }, snapshotOf(expected));
    return live?.generation === proxyGeneration;
  };
  const samePreimage = (expected: ProxyPreimage | undefined, epoch: number) => {
    const live = expected && readLive({ epoch, generation: expected.generation }, expected);
    return !!expected && live?.generation === expected.generation;
  };
  // A healthy installed matcher can outlive a quiet window; browser proof cannot.
  const forwardWithoutBrowser = (v: PublisherView | undefined) => guarded && !!v?.editingEnabled && !v.recovery;
  function matcherFreshFor(v: PublisherView): number {
    return !closing && forwardWithoutBrowser(v) && (!v.pending || v.pending.phase === "claimed") &&
      current(v.lastProven, v.proxyGeneration) && policy.read() === renderDomainPolicy(proxyPort, v.lastProven.policy)
      ? forward.freshFor({ epoch: v.epoch, generation: v.proxyGeneration }, snapshotOf(v.lastProven)) : 0;
  }
  const ownerOf = (slot: string | null) => slots.find((s) => s.slot === slot)?.ownership() ?? null;
  // A proof names the forward that carried it and every port Chrome tries first. It ends when one of them
  // changes: the carrier is gone, or Chrome now reaches another Mac before it.
  function carrierOf(slot: string | null, ports: readonly number[]): string | null {
    const at = slots.findIndex((s) => s.slot === slot);
    if (at < 0 || ownerOf(slot) === null) return null;
    return JSON.stringify(ports.slice(0, ports.indexOf(slots[at]!.port) + 1).map((port) => ownerOf(slots.find((s) => s.port === port)?.slot ?? null)));
  }
  const carried = (p: { slot: string | null; carrier: string | null }, ports: readonly number[]) =>
    p.carrier !== null && carrierOf(p.slot, ports) === p.carrier;
  function ready(v: PublisherView): boolean {
    const owned = observer.alive();
    if (!closing && owned && v.editingEnabled && !v.recovery && proven && observer.valid(proven.evidence) && carried(proven, policyPorts(proxyPort, v.lastProven.policy)) &&
        proven.epoch === v.epoch && proven.revision === v.lastProven.policy.revision && proven.generation === v.proxyGeneration &&
        current(v.lastProven, v.proxyGeneration) && policy.read() === proven.bytes) return true;
    proven = undefined;
    return false;
  }
  const wireInspect = (v: PublisherView, role: RoleIngress["identity"]["role"], includeQueue = true) => {
    const scope = { epoch: v.epoch, generation: v.proxyGeneration };
    const lifetime = ready(v) && proven ? Math.floor(Math.min(proven.evidence.expiresAt - now(), forward.freshFor(scope, snapshotOf(v.lastProven)))) : 0;
    const active = lifetime > 0 ? { revision: v.lastProven.policy.revision, domains: v.lastProven.domains } : null;
    const pending = v.pending;
    const homeForMs = role === "proxy" || (includeQueue && !active && !pending) ? matcherFreshFor(v) : 0;
    return {
      ...(homeForMs === 0 ? {} : role === "proxy" ? {
        homeMatcher: { revision: v.lastProven.policy.revision, domainsDigest: v.lastProven.domainsDigest, forMs: homeForMs },
      } : { queueBase: { revision: v.lastProven.policy.revision, domains: v.lastProven.domains } }),
      ...(guarded && role === "editor" ? { idleOnly: true } : {}),
      // A Mac that was away catches up from here. `active` carries the same list when it is present.
      ...(fleet ? { fleet: true, ...(role === "proxy" && !active && !v.recovery
        ? { sync: { revision: v.lastProven.policy.revision, domains: v.lastProven.domains } } : {}) } : {}),
      epoch: v.epoch, proxyGeneration: v.proxyGeneration, active,
      activeForMs: active ? lifetime : 0,
      lastRevision: v.lastProven.policy.revision,
      state: v.recovery ? "recovery_required" : guarded && pending?.phase === "claimed" && pending.intent.kind !== "recovery" ? "pending"
        : pending?.phase === "published" || !observer.alive() ? "activation_unknown" : pending ? "pending" : active ? "ready" : "activation_unknown",
      pending: pending && (role === "proxy" ? proxyOperation(pending) : {
        operationId: pending.operationId, phase: pending.phase, operation: pending.intent.kind,
        host: pending.intent.kind === "add" || pending.intent.kind === "remove" ? pending.intent.proposal.host : null,
      }),
      history: v.history,
    };
  };
  const token = (identity: PublisherPrincipal) => {
    const ticket = Object.freeze({});
    identities.set(ticket, identity);
    return ticket;
  };
  const fleetStatus = (v: PublisherView): FleetStatus => {
    const scope = { epoch: v.epoch, generation: v.proxyGeneration };
    return {
      epoch: v.epoch, proxyGeneration: v.proxyGeneration,
      domains: { revision: v.lastProven.policy.revision, domains: v.lastProven.domains },
      ports: policyPorts(proxyPort, v.lastProven.policy),
      routePending: v.pending?.intent.kind === "route",
      provenSlot: ready(v) && proven ? proven.slot : null,
      slotState: (slot) => forward.slotState(slot, scope),
    };
  };
  const dispatch = (identity: RoleIngress["identity"], verb: RemoteOperation, body: Buffer): unknown => {
    // Revocation wins over any session that authenticated before it.
    if (identity.role !== "joiner" && identity.slot !== undefined && devices && !devices.enrolled(identity.slot)) {
      return { ok: false, code: "unauthorized" };
    }
    if (isDeviceVerb(verb)) {
      if (!devices) return { ok: false, code: "unsupported" };
      const checked = view();
      if (closing || !checked?.ok || identity.epoch !== checked.value.epoch) return unavailable;
      let input: unknown;
      try { input = JSON.parse(utf8.decode(body)); } catch { return invalid; }
      return devices.dispatch(identity, verb, input, fleetStatus(checked.value));
    }
    if (identity.role === "joiner") return { ok: false, code: "unauthorized" };
    if (verb === "attest") {
      const checked = view();
      const v = checked?.ok ? checked.value : undefined;
      const scope = recoveryScope ?? (v ? { epoch: v.epoch, generation: v.proxyGeneration } : bootstrap);
      if (closing || identity.role !== "proxy" || identity.epoch !== scope.epoch ||
          identity.generation !== scope.generation || (!forwardWithoutBrowser(v) && !observer.alive())) return unavailable;
      try {
        if (!forward.attest(identity, JSON.parse(utf8.decode(body)))) return { ok: false, code: "receipt_mismatch" };
        devices?.proved(identity.slot ?? slots[0]!.slot);
        return { ok: true, value: null };
      } catch { return invalid; }
    }
    const ticket = token(identity);
    const read = publisher?.inspect(ticket);
    if (!publisher || !read) return unavailable;
    if (!read.ok) return read;
    const v = read.value;
    if (verb === "inspect") return { ok: true, value: wireInspect(v, identity.role) };
    if (verb === "add" || verb === "remove") {
      if (!ready(v) && matcherFreshFor(v) === 0) return v.recovery ? { ok: false, code: "recovery_required" } : unavailable;
      const result = publisher.propose(ticket, verb, body);
      return result.ok ? { ok: true, value: { operationId: result.value.operationId, revision: result.value.target.policy.revision, phase: result.value.phase } } : result;
    }
    try {
      const input: unknown = JSON.parse(utf8.decode(body));
      if (verb === "reconcile") {
        const result = publisher.reconcile(ticket, input);
        return result.ok ? { ok: true, value: wireInspect(v, identity.role, false) } : result;
      }
      if (verb === "begin") {
        if (typeof input !== "string" || input.length > 68) return invalid;
        if (v.pending?.intent.kind === "recovery" ? !observer.alive() || !samePreimage(v.pending.homePreimage, v.epoch) : !ready(v)) return unavailable;
        const result = publisher.beginActivation(ticket, input);
        return result.ok ? { ok: true, value: proxyOperation(result.value) } : result;
      }
      if (!v.pending || !observer.alive() || !current(v.pending.target, v.proxyGeneration)) return unavailable;
      const result = publisher.publish(ticket, input);
      return result.ok ? { ok: true, value: proxyOperation(result.value) } : result;
    } catch { return invalid; }
  };
  const ingress = createDomainIngress(dispatch);

  function open() {
    if (closing || publisher) throw new Error("authority already in use");
    publisher = openDomainPublisher(options);
  }

  function watch(scope: ForwardScope, expected: ProxyPreimage) {
    let last: ReturnType<typeof forward.watch> | undefined;
    return Object.assign((positive: string) => last = forward.watch(positive, scope, expected), { slot: () => last?.slot() ?? null });
  }

  async function provision(baseline: VerifiedPublisherBaseline): Promise<boolean> {
    if (closing || publisher) return false;
    const scope = { epoch: baseline.epoch, generation: baseline.proxyGeneration };
    if (bootstrap.epoch !== scope.epoch || bootstrap.generation !== scope.generation) return false;
    const base = { generation: baseline.proxyGeneration, revision: baseline.revision, domainsDigest: hashBytes(JSON.stringify([...baseline.domains].sort())) };
    const target = { epoch: baseline.epoch, revision: baseline.revision, routes: [...baseline.domains].sort() };
    const expected = renderDomainPolicy(proxyPort, target);
    if (policy.read() !== expected || !readLive(scope)) return false;
    const forwardOwner = forwardOwnership();
    if (forwardOwner === null) return false;
    const evidence = await observer.prove(target, expected, (proof) => {
      const live = readLive(scope, base);
      if (closing || publisher || forwardOwnership() !== forwardOwner || !observer.valid(proof) ||
          live?.generation !== base.generation || policy.read() !== expected) return false;
      provisionDomainPublisher(options, baseline);
      open();
      return true;
    }, watch(scope, base));
    return !!evidence;
  }

  async function observe(): Promise<boolean> {
    const checked = view();
    if (!publisher || !checked?.ok || closing || !observer.alive()) return false;
    const v = checked.value;
    const operation = v.pending;
    if (operation && operation.phase !== "claimed" && operation.phase !== "published") return false;
    const pending = operation?.phase === "published" ? operation : null;
    const target = pending?.target ?? v.lastProven;
    if (!current(target, v.proxyGeneration)) return false;
    const bytes = renderDomainPolicy(proxyPort, target.policy);
    if (policy.read() !== bytes) return false;
    const forwardOwner = forwardOwnership();
    if (forwardOwner === null) return false;
    const ports = policyPorts(proxyPort, target.policy);
    const before = new Map(slots.map(({ slot }) => [slot, carrierOf(slot, ports)]));
    const watched = watch({ epoch: v.epoch, generation: v.proxyGeneration }, {
      generation: v.proxyGeneration, revision: target.policy.revision, domainsDigest: target.domainsDigest,
    });
    const proof = await observer.prove(target.policy, bytes, (evidence) => {
      const reread = view();
      if (closing || !publisher || forwardOwnership() !== forwardOwner || !observer.valid(evidence) || !reread?.ok ||
          reread.value.epoch !== v.epoch || reread.value.proxyGeneration !== v.proxyGeneration ||
          reread.value.pending?.operationId !== operation?.operationId || reread.value.pending?.phase !== operation?.phase ||
          !current(target, v.proxyGeneration) || policy.read() !== bytes) return false;
      // A Mac that came or went during the visit makes it unclear which path the visit took.
      const slot = watched.slot();
      const carrier = carrierOf(slot, ports);
      if (slot === null || carrier === null || before.get(slot) !== carrier) return false;
      if (pending) {
        const ticket = token({ role: "observer", enrollment: enrollment.enrollment, epoch: v.epoch, generation: evidence.generation });
        const final = publisher.finalize(ticket, {
          enrollment: enrollment.enrollment, epoch: v.epoch, operationId: pending.operationId, revision: target.policy.revision,
          domainsDigest: target.domainsDigest, proxyGeneration: v.proxyGeneration, browserGeneration: evidence.generation,
          policyDigest: evidence.policyDigest, positive: evidence.positive, negative: evidence.negative,
        });
        if (!final.ok) return false;
      } else if (v.recovery || !v.editingEnabled || v.epoch !== target.policy.epoch) return false;
      proven = { epoch: v.epoch, revision: target.policy.revision, generation: v.proxyGeneration, bytes, evidence, slot, carrier };
      return true;
    }, watched);
    if (!proof) proven = undefined;
    return !!proof;
  }

  return {
    open, provision, observe, inspectLocal: view,
    fleetLocal() {
      const v = view();
      return !closing && v?.ok ? fleetStatus(v.value) : null;
    },
    // Moves the published PAC toward the registry's order. Each change is a journaled operation that
    // the next home poll carries out, so a crash at any point resumes or stays on the old order.
    reconcileRoute(ports: readonly number[]): boolean {
      const v = view();
      if (closing || !publisher || !v?.ok || v.value.pending || v.value.recovery || !v.value.editingEnabled || ports.length === 0 ||
          policyPorts(proxyPort, v.value.lastProven.policy).join() === ports.join() || !ready(v.value)) return false;
      const id = `${v.value.epoch}.${v.value.lastProven.policy.revision}.${randomBytes(16).toString("hex")}`;
      return publisher.proposeRoute(admin, id, ports).ok;
    },
    slotStateLocal(slot: string) {
      const v = view();
      const scope = recoveryScope ?? (v?.ok ? { epoch: v.value.epoch, generation: v.value.proxyGeneration } : bootstrap);
      return forward.slotState(slot, scope);
    },
    // Whether this slot's Mac answers for a list Chrome may now be using. A Mac that answers its port but
    // not for that list keeps Chrome on a proxy that refuses everything.
    slotHealthyLocal(slot: string): boolean {
      const v = view();
      const scope = recoveryScope ?? (v?.ok ? { epoch: v.value.epoch, generation: v.value.proxyGeneration } : bootstrap);
      if (!v?.ok || recoveryScope || v.value.recovery || (v.value.pending?.intent.kind === "recovery" && v.value.pending.phase !== "published")) {
        return forward.slotState(slot, scope).attested;
      }
      const { pending, lastProven } = v.value;
      const targets = !pending || pending.phase === "claimed" ? [lastProven] : pending.phase === "published" ? [pending.target] : [lastProven, pending.target];
      return targets.some((target) => forward.slotCurrent(slot, scope, snapshotOf(target)));
    },
    inspectPolicyLocal: () => publisher?.inspectPolicy(admin),
    idleProofHealth() {
      const v = view();
      if (closing || !v?.ok || !v.value.editingEnabled || v.value.pending || v.value.recovery) return null;
      const { epoch, proxyGeneration, lastProven } = v.value;
      if (policy.read() !== renderDomainPolicy(proxyPort, lastProven.policy)) return null;
      const scope = { epoch, generation: proxyGeneration };
      // Only a Mac Chrome is told to use can prove a route. One outside the list is no reason to restart.
      const routes = policyPorts(proxyPort, lastProven.policy);
      const responsive = slots.some(({ slot, port }) => routes.includes(port) && forward.slotState(slot, scope).responsive);
      const routed = responsive && current(lastProven, proxyGeneration);
      return { responsive, routed, browser: routed && ready(v.value) };
    },
    inspectIdleCandidateLocal: () => !closing && publisher ? publisher.inspectIdleCandidate(admin) : unavailable,
    inspectCompletedIdleWindowLocal: (binding: unknown) => !closing && publisher
      ? publisher.inspectCompletedIdleWindow(admin, binding) : unavailable,
    cancelIdleCandidateLocal: (binding: unknown) => !closing && publisher
      ? publisher.cancelIdleCandidate(admin, binding) : unavailable,
    admittedCount: ingress.admittedCount,
    bind(role: RoleIngress) {
      const checked = view();
      const identity = role.identity;
      const v = checked?.ok ? checked.value : null;
      const scope = recoveryScope ?? (v ? { epoch: v.epoch, generation: v.proxyGeneration } : bootstrap);
      if (closing || !scope || (!v && identity.role !== "proxy") || identity.enrollment !== enrollment.enrollment ||
          identity.epoch !== scope.epoch || (identity.role === "proxy" && identity.generation !== scope.generation)) {
        throw new Error("role outside current domain enrollment");
      }
      return ingress.bind(role);
    },
    // `judged` runs as soon as every Mac has been asked, before any slower browser work.
    async refreshRuntime(judged: () => void = () => {}) {
      const checked = view();
      const v = checked?.ok ? checked.value : undefined;
      const scope = recoveryScope ?? (v ? { epoch: v.epoch, generation: v.proxyGeneration } : bootstrap);
      const needsBrowser = !forwardWithoutBrowser(v) && !observer.alive();
      if (!scope || closing || (needsBrowser && (!v?.editingEnabled || v.pending || v.recovery))) { judged(); return false; }
      // In a closed routing state, a transport response can inform recovery, not authorize a route.
      const any = await forward.refresh(scope, !needsBrowser);
      judged();
      if (!any) return false;
      // Only the protected scheduler can renew the browser baseline. A durable
      // ordinary claim made under still-valid evidence can wait here unchanged;
      // the home runner and begin CAS still require a fresh matching baseline.
      const renewed = view();
      const claim = renewed?.ok ? renewed.value.pending : null;
      return renewed?.ok && claim?.phase === "claimed" && claim.intent.kind !== "recovery" && !ready(renewed.value)
        ? observe() : true;
    },
    prepareRecovery(scope: ForwardScope) {
      const checked = view();
      if (closing || !checked?.ok || checked.value.editingEnabled || checked.value.pending ||
          scope.epoch !== checked.value.epoch || !domainTag(scope.generation)) return false;
      if (recoveryScope) return recoveryScope.epoch === scope.epoch && recoveryScope.generation === scope.generation;
      recoveryScope = Object.freeze({ ...scope });
      return true;
    },
    async disable(epoch: number) {
      const result = publisher?.disable(admin, epoch);
      if (result?.ok) {
        proven = undefined;
        recoveryScope = undefined;
        forward.fence();
        await ingress.retireBefore(result.value);
      }
      return result;
    },
    authorizeRecovery(request: Parameters<NonNullable<typeof publisher>["authorizeRecovery"]>[1]) {
      const scope = { epoch: request.epoch, generation: request.proxyGeneration };
      if (recoveryScope?.epoch !== scope.epoch || recoveryScope.generation !== scope.generation) return unavailable;
      const preimage = readLive(scope);
      if (!preimage || !observer.alive()) return unavailable;
      const result = publisher?.authorizeRecovery(admin, request, preimage);
      if (result?.ok) recoveryScope = undefined;
      return result;
    },
    async close() {
      closing = true;
      forward.fence();
      await ingress.close();
      publisher?.close();
      publisher = undefined;
    },
  };
}
