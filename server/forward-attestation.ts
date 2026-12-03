import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { domainDigest, domainTag, domainUInt, proofHost, wireObject } from "../src/domain-wire";
import type { ProxyPreimage } from "../src/domain-publisher";

const NONCE_MS = 3800;
const LIVE_MS = 10000;
export interface ForwardScope { epoch: number; generation: string }
interface Probe {
  epoch: number;
  generation: string;
  owner: number;
  expires: number;
  expected?: ProxyPreimage;
  resolve: (value: ProxyPreimage | null) => void;
}

// Owned supervisor only. The port is the enrolled loopback forward, never a request argument.
// Challenges are not returned on SSH commands; only the actual forwarded CONNECT reveals them.
export function createForwardAttestation(enrollment: string, port: number, ownership: () => number | null, now = () => performance.now()) {
  if (!domainTag(enrollment) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid attestation enrollment");
  const probes = new Map<string, Probe>();
  let live: { owner: number; scope: ForwardScope; snapshot: ProxyPreimage | null; expires: number } | undefined;
  let refreshing = false;
  let fenceGeneration = 0;

  function liveFor(scope: ForwardScope) {
    if (!live || live.owner !== ownership() || now() >= live.expires) { live = undefined; return null; }
    return live.scope.epoch === scope.epoch && live.scope.generation === scope.generation ? live : null;
  }

  function current(scope: ForwardScope): ProxyPreimage | null {
    return liveFor(scope)?.snapshot ?? null;
  }

  function freshFor(scope: ForwardScope): number {
    return current(scope) && live ? Math.max(0, Math.floor(live.expires - now())) : 0;
  }

  function arm(host: string, scope: ForwardScope, expected?: ProxyPreimage) {
    const owner = ownership();
    if (owner === null || probes.size >= 3 || probes.has(host)) throw new Error("forward attestation unavailable");
    const { promise, resolve } = Promise.withResolvers<ProxyPreimage | null>();
    const probe = { ...scope, owner, expected, expires: now() + NONCE_MS, resolve };
    const close = () => {
      clearTimeout(timer);
      if (probes.get(host) === probe) probes.delete(host);
      resolve(null);
    };
    const timer = setTimeout(close, NONCE_MS);
    probes.set(host, probe);
    return { promise, close, owner, expires: probe.expires };
  }

  function attest(identity: { enrollment: string; epoch: number; generation: string }, value: unknown): boolean {
    const claim = wireObject(value);
    if (identity.enrollment !== enrollment || !claim || Object.keys(claim).length !== 6 || claim.enrollment !== enrollment ||
        !proofHost(claim.host) || claim.epoch !== identity.epoch || claim.generation !== identity.generation ||
        !domainUInt(claim.revision) || !domainDigest(claim.domainsDigest)) return false;
    const probe = probes.get(claim.host);
    if (!probe || probe.epoch !== identity.epoch || probe.generation !== identity.generation ||
        probe.owner !== ownership() || now() >= probe.expires ||
        (probe.expected && (claim.revision !== probe.expected.revision || claim.domainsDigest !== probe.expected.domainsDigest))) return false;
    probes.delete(claim.host);
    probe.resolve({ generation: identity.generation, revision: claim.revision, domainsDigest: claim.domainsDigest });
    return true;
  }

  function connectCanary(host: string): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const socket = createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => socket.destroy(), NONCE_MS);
    let head = "";
    socket.on("error", () => socket.destroy());
    socket.once("close", () => { clearTimeout(timer); resolve(false); });
    socket.once("connect", () => socket.write(`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`));
    socket.on("data", (chunk: Buffer) => {
      if (head.length + chunk.length > 1024) return socket.destroy();
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      resolve(head.startsWith("HTTP/1.1 403 Forbidden\r\n"));
      socket.destroy();
    });
    return promise;
  }

  async function refresh(scope: ForwardScope, attestRoute = true): Promise<boolean> {
    if (refreshing || ownership() === null) return false;
    refreshing = true;
    const started = fenceGeneration;
    const host = `${randomBytes(16).toString("hex")}.live.pac.invalid`;
    let probe: ReturnType<typeof arm> | undefined;
    try {
      probe = arm(host, scope);
      const [refused, snapshot] = await Promise.all([connectCanary(host), probe.promise]);
      if (!refused || started !== fenceGeneration || ownership() !== probe.owner) {
        live = undefined;
        return false;
      }
      // A raw response distinguishes a live transport from a stale SSH listener.
      // Only a fresh authenticated snapshot can be used as route evidence.
      const verified = attestRoute && now() < probe.expires ? snapshot : null;
      live = { owner: probe.owner, scope, snapshot: verified, expires: now() + LIVE_MS };
      return verified !== null;
    } catch { live = undefined; return false; }
    finally { probe?.close(); refreshing = false; }
  }

  function watch(positive: string, scope: ForwardScope, expected: ProxyPreimage) {
    const probe = arm(positive, scope, expected);
    const started = fenceGeneration;
    let seen = false;
    return {
      positiveSeen: async () => seen = (await probe.promise) !== null,
      valid: () => seen && started === fenceGeneration && ownership() === probe.owner && now() < probe.expires,
      close: probe.close,
    };
  }

  function fence() {
    fenceGeneration++;
    live = undefined;
    for (const probe of probes.values()) probe.resolve(null);
    probes.clear();
  }
  return { attest, current, freshFor, responsive: (scope: ForwardScope) => liveFor(scope) !== null, refresh, watch, fence };
}

export interface ForwardSlot {
  readonly slot: string;
  readonly port: number;
  // Advances whenever this slot's listener changes hands. Null while no enrolled forward holds the port.
  ownership(): number | null;
}

// One independent attestation per home slot, so no Mac can speak for another one's port.
// Slots are given in failover order through `order`, which may change while running.
export function createForwardFleet(enrollment: string, slots: readonly ForwardSlot[], now = () => performance.now(),
  order: () => readonly string[] = () => slots.map(({ slot }) => slot)) {
  if (slots.length === 0 || new Set(slots.map((s) => s.slot)).size !== slots.length ||
      new Set(slots.map((s) => s.port)).size !== slots.length) throw new Error("invalid forward slots");
  const members = new Map(slots.map(({ slot, port, ownership }) =>
    [slot, createForwardAttestation(enrollment, port, ownership, now)]));
  const ranked = () => order().flatMap((slot) => {
    const member = members.get(slot);
    return member ? [[slot, member] as const] : [];
  });
  const same = (live: ProxyPreimage, expected?: Omit<ProxyPreimage, "generation">) =>
    !expected || live.revision === expected.revision && live.domainsDigest === expected.domainsDigest;
  function currentSlot(scope: ForwardScope, expected?: Omit<ProxyPreimage, "generation">) {
    for (const [slot, member] of ranked()) {
      const live = member.current(scope);
      if (live && same(live, expected)) return { slot, live };
    }
    return null;
  }
  return {
    attest: (identity: { enrollment: string; epoch: number; generation: string; slot?: string }, value: unknown) =>
      members.get(identity.slot ?? slots[0]!.slot)?.attest(identity, value) ?? false,
    current: (scope: ForwardScope, expected?: Omit<ProxyPreimage, "generation">) => currentSlot(scope, expected)?.live ?? null,
    currentSlot,
    freshFor: (scope: ForwardScope, expected?: Omit<ProxyPreimage, "generation">) => Math.max(0, ...ranked().map(([, member]) => {
      const live = member.current(scope);
      return live && same(live, expected) ? member.freshFor(scope) : 0;
    })),
    responsive: (scope: ForwardScope) => ranked().some(([, member]) => member.responsive(scope)),
    slotState: (slot: string, scope: ForwardScope) => {
      const member = members.get(slot);
      return { responsive: member?.responsive(scope) ?? false, attested: !!member?.current(scope) };
    },
    slotCurrent: (slot: string, scope: ForwardScope, expected: Omit<ProxyPreimage, "generation">) => {
      const live = members.get(slot)?.current(scope);
      return !!live && same(live, expected);
    },
    async refresh(scope: ForwardScope, attestRoute = true): Promise<boolean> {
      return (await Promise.all(ranked().map(([, member]) => member.refresh(scope, attestRoute)))).some(Boolean);
    },
    // Chrome picks the proxy, so the challenge is armed on every live slot and the first one to
    // attest it names the Mac that carried the request.
    watch(positive: string, scope: ForwardScope, expected: ProxyPreimage) {
      const armed = ranked().flatMap(([slot, member]) => {
        try { return [{ slot, watch: member.watch(positive, scope, expected) }]; } catch { return []; }
      });
      if (armed.length === 0) throw new Error("forward attestation unavailable");
      let seen: (typeof armed)[number] | undefined;
      const first = Promise.any(armed.map(async (entry) => {
        if (!(await entry.watch.positiveSeen())) throw new Error("not this slot");
        return seen ??= entry;
      }));
      first.catch(() => {});
      return {
        positiveSeen: () => first.then(() => true, () => false),
        valid: () => seen?.watch.valid() ?? false,
        slot: () => seen?.slot ?? null,
        close: () => { for (const { watch } of armed) watch.close(); },
      };
    },
    fence() { for (const member of members.values()) member.fence(); },
  };
}
