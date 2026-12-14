import { randomBytes } from "node:crypto";
import { HEARTBEAT_STALE_MS, INVITE_LIMIT, INVITE_TTL, deviceId, deviceKeys, deviceMode, deviceName, deviceRole, inviteId, proofMatches,
  publicKeyBody, type DeviceKeys, type DeviceMode, type DeviceRole, type ConsumerView, type DeviceState, type FleetView, type JoinGrant } from "../src/device-protocol";
import type { DeviceVerb } from "../src/domain-protocol";
import { domainDigest, domainTag, domainUInt, wireObject } from "../src/domain-wire";
import type { DeviceControl, FleetStatus } from "./domain-authority";
import type { RoleIngress } from "./domain-ingress";

// The VPS's record of which Mac holds which slot. Array order is failover priority. Slots, ports and
// accounts are provisioned by root; this registry only says who holds them.
export interface DeviceRecord {
  id: string;
  name: string;
  slot: string;
  // Null: root installed this device's public keys by hand, so the registry never rewrites them.
  keys: DeviceKeys | null;
  // The role epoch those keys belong to.
  epoch: number;
}
interface InviteRecord {
  id: string;
  name: string;
  role: DeviceRole;
  slot: string;
  publicKey: string;
  proofDigest: string;
  expiresAt: number;
  // The Mac that made it. Its unused invites end when it is revoked.
  by: string;
  // Set by the first join. Until expiry the same Mac may repeat it, so a lost reply is not a lost slot.
  usedBy: { device: string; keys: DeviceKeys } | null;
}
export interface RegistryState {
  version: 1;
  enrollment: string;
  devices: DeviceRecord[];
  invites: InviteRecord[];
}

export interface RegistrySlot { slot: string; port: number; users(epoch: number): JoinGrant["users"] | null }
export interface RegistryStore { load(): unknown; save(state: RegistryState): void }
// Public keys only. The registry file is the truth; these files are rewritten from it.
export interface KeyFiles {
  present(slot: string): boolean;
  // Every key body now installed for a slot, including those root installed by hand.
  bodies(): ReadonlySet<string>;
  install(slot: string, keys: DeviceKeys, epoch: number): void;
  remove(slot: string): void;
  invites(publicKeys: readonly string[]): void;
}

export interface RegistryOptions {
  enrollment: string;
  slots: readonly RegistrySlot[];
  // Null when the server has no invite account provisioned: devices are then fixed.
  inviteUser: string | null;
  store: RegistryStore;
  keys: KeyFiles;
  // Ends every live SSH session of the slot. Called after its keys are gone.
  evict(slot: string): void;
  now?: () => number;
  // The latest consumer-side probe result, when the server runs one.
  consumer?: () => ConsumerView | null;
}

const ok = <T>(value: T) => ({ ok: true as const, value });
const fail = (code: "invalid_request" | "unauthorized" | "unsupported" | "unknown_device" | "last_device" | "no_free_slot" |
  "invite_invalid" | "limit" | "conflict" | "unavailable") => ({ ok: false as const, code });
const iso = (ms: number) => new Date(ms).toISOString();

function exact(value: unknown, fields: string): Record<string, unknown> | null {
  const o = wireObject(value);
  const names = fields.split(" ");
  return o && Object.keys(o).length === names.length && names.every((name) => Object.hasOwn(o, name)) ? o : null;
}

function parseState(raw: unknown, options: RegistryOptions): RegistryState {
  const invalid = () => new Error("invalid device registry");
  const o = exact(raw, "version enrollment devices invites");
  if (!o || o.version !== 1 || o.enrollment !== options.enrollment || !Array.isArray(o.devices) || !Array.isArray(o.invites) ||
      o.invites.length > INVITE_LIMIT) throw invalid();
  const known = new Set(options.slots.map((s) => s.slot));
  const devices = o.devices.map((entry: unknown): DeviceRecord => {
    const d = exact(entry, "id name slot keys epoch");
    const keys = d && d.keys !== null ? deviceKeys(d.keys) : null;
    if (!d || !deviceId(d.id) || !deviceName(d.name) || !domainTag(d.slot) || !known.has(d.slot) || (d.keys !== null && !keys) || !domainUInt(d.epoch)) throw invalid();
    return { id: d.id, name: d.name, slot: d.slot, keys, epoch: d.epoch };
  });
  const invites = o.invites.map((entry: unknown): InviteRecord => {
    const n = exact(entry, "id name role slot publicKey proofDigest expiresAt by usedBy");
    const used = n && n.usedBy !== null ? exact(n.usedBy, "device keys") : null;
    const usedKeys = used && deviceKeys(used.keys);
    if (!n || !inviteId(n.id) || !deviceName(n.name) || !deviceRole(n.role) || !domainTag(n.slot) || !known.has(n.slot) ||
        !publicKeyBody(n.publicKey) || !domainDigest(n.proofDigest) || !domainUInt(n.expiresAt) || !deviceId(n.by) ||
        (n.usedBy !== null && (!used || !deviceId(used.device) || !usedKeys))) throw invalid();
    return { id: n.id, name: n.name, role: n.role, slot: n.slot, publicKey: n.publicKey, proofDigest: n.proofDigest, expiresAt: n.expiresAt, by: n.by,
      usedBy: used && usedKeys ? { device: used.device as string, keys: usedKeys } : null };
  });
  for (const values of [devices.map((d) => d.id), devices.map((d) => d.slot), invites.map((n) => n.id)]) {
    if (new Set(values).size !== values.length) throw invalid();
  }
  return { version: 1, enrollment: options.enrollment, devices, invites };
}

export function openDeviceRegistry(options: RegistryOptions) {
  const { slots, store, keys } = options;
  const now = options.now ?? Date.now;
  const slotInfo = new Map(slots.map((s) => [s.slot, s]));
  const heartbeats = new Map<string, { mode: DeviceMode; at: number }>();
  const proofs = new Map<string, number>();
  const randomId = (prefix: string) => `${prefix}-${randomBytes(8).toString("hex")}`;

  const saved = store.load();
  let state: RegistryState = saved !== undefined ? parseState(saved, options)
    : { version: 1, enrollment: options.enrollment, invites: [], devices: [] };
  // Until the first Mac is recorded, the Macs whose keys root installed by hand are the enrolled ones, in
  // slot order. After that only an invite adds a Mac: the last one cannot be revoked, so this never reruns.
  function adopt() {
    if (state.devices.length > 0) return;
    const devices = slots.filter((s) => keys.present(s.slot))
      .map((s, i): DeviceRecord => ({ id: randomId("d"), name: `Mac ${i + 1}`, slot: s.slot, keys: null, epoch: 0 }));
    if (devices.length > 0) save({ ...state, devices });
  }

  function save(next: RegistryState) {
    store.save(next);
    state = next;
  }
  const activeInvites = () => state.invites.filter((n) => n.expiresAt > now());
  const enrolled = (slot: string) => {
    adopt();
    return state.devices.some((d) => d.slot === slot);
  };

  // Key files follow the registry. Order matters on removal: keys go first, then live sessions.
  function project() {
    for (const { slot } of slots) {
      const device = state.devices.find((d) => d.slot === slot);
      if (state.devices.length === 0) continue;
      if (!device) {
        // Every file, even when the first is gone: a crash may have stopped an earlier removal halfway.
        keys.remove(slot);
        options.evict(slot);
      } else if (device.keys) keys.install(slot, device.keys, device.epoch);
    }
    if (options.inviteUser !== null) keys.invites(activeInvites().map((n) => n.publicKey));
  }

  function expire() {
    if (state.invites.length === activeInvites().length) return;
    save({ ...state, invites: activeInvites() });
    keys.invites(state.invites.map((n) => n.publicKey));
  }

  function view(fleet: FleetStatus, self?: string): FleetView {
    const heartbeatFresh = (slot: string) => {
      const beat = heartbeats.get(slot);
      return beat && now() - beat.at < HEARTBEAT_STALE_MS ? beat : null;
    };
    const live = state.devices.filter((d) => fleet.slotState(d.slot).responsive);
    // PAC order decides who routes until Chrome's own proof says otherwise.
    const routed = fleet.ports.flatMap((port) => live.find((d) => slotInfo.get(d.slot)?.port === port) ?? []);
    const proven = live.find((d) => d.slot === fleet.provenSlot) ?? null;
    const active = proven ?? routed[0] ?? null;
    const desired = desiredPorts();
    const consumer = options.consumer?.() ?? null;
    return {
      devices: state.devices.map((d, i) => {
        const beat = heartbeats.get(d.slot);
        const proof = proofs.get(d.slot);
        const deviceState: DeviceState = d === active ? "active" : live.includes(d) ? "standby"
          : heartbeatFresh(d.slot)?.mode === "monitor" ? "monitor" : "offline";
        return { id: d.id, name: d.name, slot: d.slot, port: slotInfo.get(d.slot)!.port, priority: i + 1, role: i === 0 ? "primary" : "fallback",
          state: deviceState, lastHeartbeat: beat ? iso(beat.at) : null, lastProof: proof ? iso(proof) : null, self: d.slot === self };
      }),
      invites: activeInvites().filter((n) => !n.usedBy).map((n) => ({ id: n.id, name: n.name, role: n.role, slot: n.slot, expiresAt: iso(n.expiresAt) })),
      activeDevice: active?.id ?? null, activeProven: proven !== null,
      route: { state: !fleet.routePending && desired.join() === fleet.ports.join() ? "applied" : "pending", ports: [...fleet.ports] },
      domains: { revision: fleet.domains.revision, count: fleet.domains.domains.length },
      freeSlots: freeSlots().length,
      ...(consumer && { consumer }),
    };
  }

  // Failover order as ports: the enrolled Macs, then the slots nobody holds. Unheld ports stay listed, and
  // the kernel guard keeps them closed, so a new Mac works even when no Mac is up to prove a route change.
  const desiredPorts = () => {
    const held = state.devices.map((d) => slotInfo.get(d.slot)!.port);
    return held.length === 0 ? [] : [...held, ...slots.map((s) => s.port).filter((port) => !held.includes(port))];
  };
  // No key may ever serve two accounts: the SSH guard stops the whole service when one does.
  const takenKeys = () => new Set([...keys.bodies(), ...state.devices.flatMap((d) => d.keys ? Object.values(d.keys) : []),
    ...state.invites.map((n) => n.publicKey)]);

  const freeSlots = () => slots.filter(({ slot }) => !enrolled(slot) && !activeInvites().some((n) => !n.usedBy && n.slot === slot));

  adopt();
  project();

  function invite(input: unknown, by: string, fleet: FleetStatus) {
    const o = exact(input, "name role ttlMs publicKey proofDigest");
    if (!o || !deviceName(o.name) || !deviceRole(o.role) || !domainUInt(o.ttlMs) || o.ttlMs < INVITE_TTL.minMs || o.ttlMs > INVITE_TTL.maxMs ||
        !publicKeyBody(o.publicKey) || !domainDigest(o.proofDigest)) return fail("invalid_request");
    if (options.inviteUser === null) return fail("unsupported");
    expire();
    if (state.invites.length >= INVITE_LIMIT) return fail("limit");
    if (takenKeys().has(o.publicKey) || state.invites.some((n) => n.proofDigest === o.proofDigest)) return fail("conflict");
    const slot = freeSlots()[0];
    if (!slot) return fail("no_free_slot");
    // A Mac on a port Chrome does not list yet could not carry the proof that adds it.
    if (!fleet.ports.includes(slot.port)) return fail("conflict");
    const record: InviteRecord = { id: randomId("i"), name: o.name, role: o.role, slot: slot.slot, publicKey: o.publicKey,
      proofDigest: o.proofDigest, expiresAt: now() + o.ttlMs, by, usedBy: null };
    save({ ...state, invites: [...state.invites, record] });
    keys.invites(activeInvites().map((n) => n.publicKey));
    return ok({ inviteId: record.id, user: options.inviteUser, slot: record.slot, port: slot.port, expiresAt: record.expiresAt });
  }

  function join(input: unknown, fleet: FleetStatus) {
    const o = exact(input, "inviteId proof keys");
    const offered = o && deviceKeys(o.keys);
    if (!o || !offered) return fail("invalid_request");
    expire();
    const record = state.invites.find((n) => n.id === o.inviteId);
    // One answer for unknown, expired, used and wrong: nothing here helps someone guess.
    if (!record || !proofMatches(o.proof, record.proofDigest)) return fail("invite_invalid");
    const same = (a: DeviceKeys, b: DeviceKeys) => a.tunnel === b.tunnel && a.editor === b.editor && a.proxy === b.proxy;
    let device: DeviceRecord | undefined;
    if (record.usedBy) {
      device = state.devices.find((d) => d.id === record.usedBy!.device);
      if (!device || !same(record.usedBy.keys, offered)) return fail("invite_invalid");
    } else {
      if (enrolled(record.slot) || !slotInfo.get(record.slot)?.users(fleet.epoch)) return fail("invite_invalid");
      const taken = takenKeys();
      if (Object.values(offered).some((key) => taken.has(key))) return fail("invite_invalid");
      // Nothing of an earlier holder may outlive the claim: no key of any epoch, no session.
      keys.remove(record.slot);
      options.evict(record.slot);
      const joined: DeviceRecord = device = { id: randomId("d"), name: record.name, slot: record.slot, keys: offered, epoch: fleet.epoch };
      const devices = record.role === "primary" ? [joined, ...state.devices] : [...state.devices, joined];
      heartbeats.delete(record.slot);
      proofs.delete(record.slot);
      // The claim is durable before the keys work, so a crash here leaves a slot the same code can finish.
      save({ ...state, devices, invites: state.invites.map((n) => n === record ? { ...n, usedBy: { device: joined.id, keys: offered } } : n) });
    }
    const slot = slotInfo.get(device.slot)!;
    const users = slot.users(device.epoch);
    if (!users || device.epoch !== fleet.epoch) return fail("invite_invalid");
    keys.install(device.slot, offered, device.epoch);
    const grant: Omit<JoinGrant, "baseline"> & { baseline: { revision: number; domains: readonly string[] } } = {
      device: { id: device.id, name: device.name, slot: device.slot, role: record.role }, port: slot.port, users,
      enrollment: options.enrollment, epoch: fleet.epoch, proxyGeneration: fleet.proxyGeneration, baseline: fleet.domains,
    };
    return ok(grant);
  }

  function promote(input: unknown, fleet: FleetStatus, self?: string) {
    const o = exact(input, "deviceId");
    if (!o || !deviceId(o.deviceId)) return fail("invalid_request");
    const device = state.devices.find((d) => d.id === o.deviceId);
    if (!device) return fail("unknown_device");
    if (state.devices[0] !== device) save({ ...state, devices: [device, ...state.devices.filter((d) => d !== device)] });
    return ok(view(fleet, self));
  }

  function revoke(id: unknown) {
    if (inviteId(id)) {
      const found = state.invites.find((n) => n.id === id && !n.usedBy);
      if (!found) return fail("invite_invalid");
      save({ ...state, invites: state.invites.filter((n) => n !== found) });
      keys.invites(activeInvites().map((n) => n.publicKey));
      return ok(null);
    }
    if (!deviceId(id)) return fail("invalid_request");
    const device = state.devices.find((d) => d.id === id);
    if (!device) return fail("unknown_device");
    // Removing the last Mac would leave nobody able to invite a new one.
    if (state.devices.length === 1) return fail("last_device");
    save({ ...state, devices: state.devices.filter((d) => d !== device),
      invites: state.invites.filter((n) => n.by !== device.id && n.usedBy?.device !== device.id) });
    heartbeats.delete(device.slot);
    proofs.delete(device.slot);
    project();
    return ok(null);
  }

  const control: DeviceControl = {
    enrolled,
    order: () => state.devices.map((d) => d.slot),
    proved: (slot) => { proofs.set(slot, now()); },
    dispatch(identity: RoleIngress["identity"], verb: DeviceVerb, input: unknown, fleet: FleetStatus) {
      try {
        if (verb === "join") return identity.role === "joiner" ? join(input, fleet) : fail("unauthorized");
        const self = identity.slot;
        if (identity.role !== "editor" || self === undefined || !enrolled(self)) return fail("unauthorized");
        if (verb === "status") {
          const o = wireObject(input);
          return o && Object.keys(o).length === 0 ? ok(view(fleet, self)) : fail("invalid_request");
        }
        if (verb === "heartbeat") {
          const o = exact(input, "mode");
          if (!o || !deviceMode(o.mode)) return fail("invalid_request");
          heartbeats.set(self, { mode: o.mode, at: now() });
          return ok(view(fleet, self));
        }
        const me = state.devices.find((d) => d.slot === self)!;
        if (verb === "invite") return invite(input, me.id, fleet);
        if (verb === "promote") return promote(input, fleet, self);
        const o = exact(input, "deviceId");
        if (!o) return fail("invalid_request");
        // A Mac cannot cut itself off by accident; another Mac or root removes it.
        if (me.id === o.deviceId) return fail("conflict");
        const revoked = revoke(o.deviceId);
        return revoked.ok ? ok(view(fleet, self)) : revoked;
      } catch { return fail("unavailable"); }
    },
  };

  return {
    ...control,
    view,
    revoke,
    desiredPorts,
    unclaimed: () => {
      adopt();
      return state.devices.length === 0 ? [] : slots.map((s) => s.slot).filter((slot) => !enrolled(slot));
    },
    expire,
  };
}

export type DeviceRegistry = ReturnType<typeof openDeviceRegistry>;
