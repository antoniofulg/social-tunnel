import { createHash, createPrivateKey, createPublicKey, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { domainTag, domainUInt, wireObject } from "./domain-wire";
import { parseDomainRevision, type ManagedDomainSnapshot } from "./managed-domains";
import { sshHostKey } from "./host";

// What the home tools and the VPS authority say to each other about Macs. Every reader here treats
// its input as untrusted: the VPS does not trust a Mac's fields and a Mac does not trust the VPS's.

export type DeviceRole = "primary" | "fallback";
export type DeviceMode = "active" | "monitor";
export type DeviceState = "active" | "standby" | "monitor" | "offline";
export type RouteState = "applied" | "pending";

export interface DeviceView {
  id: string;
  name: string;
  slot: string;
  port: number;
  priority: number;
  role: DeviceRole;
  state: DeviceState;
  lastHeartbeat: string | null;
  lastProof: string | null;
  self: boolean;
}
export interface InviteView { id: string; name: string; role: DeviceRole; slot: string; expiresAt: string }
export interface FleetView {
  devices: DeviceView[];
  invites: InviteView[];
  activeDevice: string | null;
  // `proven`: the server's own Chrome reached this Mac's proxy within the current proof window.
  activeProven: boolean;
  route: { state: RouteState; ports: number[] };
  domains: { revision: number; count: number };
  freeSlots: number;
  // Whether the server's consumer (the agents' sandbox) reached the tunnel, as the server last measured it.
  consumer?: ConsumerView;
}
export const CONSUMER_REASONS = { ok: ["none"], failed: ["consumer_blocked", "invalid_config"], unknown: ["tunnel_down"] } as const;
export type ConsumerState = keyof typeof CONSUMER_REASONS;
export interface ConsumerView { state: ConsumerState; reason: string; ageSeconds: number }
export const CONSUMER_MAX_AGE_S = 86_400;
export const CONSUMER_STALE_S = 900;
export function parseConsumer(value: unknown): ConsumerView | null {
  const o = wireObject(value);
  if (!o || typeof o.state !== "string" || !Object.hasOwn(CONSUMER_REASONS, o.state)) return null;
  const state = o.state as ConsumerState;
  if (!(CONSUMER_REASONS[state] as readonly unknown[]).includes(o.reason) || !Number.isInteger(o.ageSeconds) ||
      (o.ageSeconds as number) < 0 || (o.ageSeconds as number) > CONSUMER_MAX_AGE_S) return null;
  return { state, reason: o.reason as string, ageSeconds: o.ageSeconds as number };
}

export const DEVICE_LIMIT = 4;
export const INVITE_LIMIT = 4;
export const INVITE_TTL = { defaultMs: 15 * 60_000, minMs: 60_000, maxMs: 24 * 3600_000 } as const;
export const HEARTBEAT_MS = 15_000;
export const HEARTBEAT_STALE_MS = 50_000;

// Shown in menus, tables and logs: printable text with no control, quote or markup characters.
export const deviceName = (v: unknown): v is string =>
  typeof v === "string" && /^[\p{L}\p{N}][\p{L}\p{N} ._'’()-]{0,39}$/u.test(v) && v.trim() === v;
export const deviceId = (v: unknown): v is string => typeof v === "string" && /^d-[0-9a-f]{16}$/.test(v);
export const inviteId = (v: unknown): v is string => typeof v === "string" && /^i-[0-9a-f]{16}$/.test(v);
export const deviceRole = (v: unknown): v is DeviceRole => v === "primary" || v === "fallback";
export const deviceMode = (v: unknown): v is DeviceMode => v === "active" || v === "monitor";
const stateOf = (v: unknown): v is DeviceState => v === "active" || v === "standby" || v === "monitor" || v === "offline";
const userName = (v: unknown): v is string => typeof v === "string" && /^[a-z_][a-z0-9_-]{0,30}$/.test(v);
const portNumber = (v: unknown): v is number => domainUInt(v) && v >= 1 && v <= 65535;
const stamp = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v);
const stampOrNull = (v: unknown): v is string | null => v === null || stamp(v);

const ED25519 = "ssh-ed25519";
const field = (bytes: Buffer) => {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  return Buffer.concat([size, bytes]);
};
const publicBlob = (raw: Buffer) => Buffer.concat([field(Buffer.from(ED25519)), field(raw)]);

// Exactly one ed25519 public key as base64. Nothing that could add an authorized_keys option,
// a second line or a comment survives this.
export function publicKeyBody(v: unknown): v is string {
  if (typeof v !== "string" || !/^[A-Za-z0-9+/]{68}$/.test(v)) return false;
  const bytes = Buffer.from(v, "base64");
  return bytes.length === 51 && bytes.subarray(0, 19).equals(publicBlob(Buffer.alloc(32)).subarray(0, 19));
}

export interface DeviceKeys { tunnel: string; editor: string; proxy: string }
export function deviceKeys(v: unknown): DeviceKeys | null {
  const o = wireObject(v);
  if (!o || Object.keys(o).length !== 3 || !publicKeyBody(o.tunnel) || !publicKeyBody(o.editor) || !publicKeyBody(o.proxy) ||
      new Set([o.tunnel, o.editor, o.proxy]).size !== 3) return null;
  return { tunnel: o.tunnel, editor: o.editor, proxy: o.proxy };
}

// An unencrypted OpenSSH private key for this seed, the form ssh2 and sshd tools read.
function openSshPrivateKey(seed: Buffer): { private: Buffer; body: string } {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const spki = createPublicKey(createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" });
  const raw = spki.subarray(spki.length - 32);
  const blob = publicBlob(raw);
  const check = randomBytes(4);
  let secret = Buffer.concat([check, check, field(Buffer.from(ED25519)), field(raw), field(Buffer.concat([seed, raw])), field(Buffer.from("social-tunnel"))]);
  const pad = (8 - (secret.length % 8)) % 8;
  secret = Buffer.concat([secret, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))]);
  const count = Buffer.from([0, 0, 0, 1]);
  const none = field(Buffer.from("none"));
  const body = Buffer.concat([Buffer.from("openssh-key-v1\0"), none, none, field(Buffer.alloc(0)), count, field(blob), field(secret)]);
  pkcs8.fill(0);
  secret.fill(0);
  const lines = body.toString("base64").match(/.{1,70}/g)!.join("\n");
  body.fill(0);
  return { private: Buffer.from(`-----BEGIN OPENSSH PRIVATE KEY-----\n${lines}\n-----END OPENSSH PRIVATE KEY-----\n`), body: blob.toString("base64") };
}

// A fresh key for this Mac. Built here rather than by ssh2's generator, which occasionally emits a
// key its own parser refuses.
export function generateDeviceKey(): { private: Buffer; body: string } {
  const seed = randomBytes(32);
  try { return openSshPrivateKey(seed); } finally { seed.fill(0); }
}

const SECRET_BYTES = 32;
const derive = (secret: Buffer, use: string) => Buffer.from(hkdfSync("sha256", secret, "social-tunnel-invite-v1", use, 32));

// The inviting Mac makes the secret. The VPS gets a public key and a hash, so nothing it stores can
// be used to join; the new Mac derives the matching private key and proof from the code.
export function inviteCredential(secret: Buffer) {
  const seed = derive(secret, "ssh");
  const proof = derive(secret, "proof").toString("hex");
  try {
    const key = openSshPrivateKey(seed);
    return { key: key.private, publicKey: key.body, proof, proofDigest: proofDigestOf(proof) };
  } finally { seed.fill(0); }
}
export const proofDigestOf = (proof: string) => createHash("sha256").update(proof).digest("hex");
export function proofMatches(proof: unknown, digest: string): boolean {
  return typeof proof === "string" && /^[0-9a-f]{64}$/.test(proof) &&
    timingSafeEqual(Buffer.from(proofDigestOf(proof), "hex"), Buffer.from(digest, "hex"));
}
export const newInviteSecret = () => randomBytes(SECRET_BYTES);

export interface InviteCode {
  host: string;
  port: number;
  hostKey: string;
  user: string;
  enrollment: string;
  inviteId: string;
  role: DeviceRole;
  expiresAt: number;
  secret: Buffer;
}

const PREFIX = "stj1.";
const CODE_LIMIT = 2048;

export function encodeInviteCode(c: InviteCode): string {
  return PREFIX + Buffer.from(JSON.stringify([c.host, c.port, c.hostKey, c.user, c.enrollment, c.inviteId, c.role, c.expiresAt,
    c.secret.toString("base64url")])).toString("base64url");
}

// Null for anything that is not a complete code: there is no default host key to fall back to.
export function decodeInviteCode(text: unknown): InviteCode | null {
  if (typeof text !== "string" || text.length > CODE_LIMIT || !text.startsWith(PREFIX) || !/^[A-Za-z0-9_-]+$/.test(text.slice(PREFIX.length))) return null;
  let raw: unknown;
  try { raw = JSON.parse(Buffer.from(text.slice(PREFIX.length), "base64url").toString("utf8")); } catch { return null; }
  if (!Array.isArray(raw) || raw.length !== 9) return null;
  const [host, port, hostKey, user, enrollment, id, role, expiresAt, encoded] = raw as unknown[];
  if (typeof host !== "string" || !/^[A-Za-z0-9.:-]{1,253}$/.test(host) || !portNumber(port) || !sshHostKey(hostKey) ||
      !userName(user) || !domainTag(enrollment) || !inviteId(id) || !deviceRole(role) || !domainUInt(expiresAt) ||
      typeof encoded !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(encoded)) return null;
  const secret = Buffer.from(encoded, "base64url");
  return secret.length === SECRET_BYTES
    ? { host, port, hostKey, user, enrollment, inviteId: id, role, expiresAt, secret } : null;
}

// What a successful join tells the new Mac. The host key is not in it: the pin only comes from the code.
export interface JoinGrant {
  device: { id: string; name: string; slot: string; role: DeviceRole };
  port: number;
  users: { tunnel: string; editor: string; proxy: string };
  enrollment: string;
  epoch: number;
  proxyGeneration: string;
  baseline: ManagedDomainSnapshot;
}

export function parseJoinGrant(value: unknown): JoinGrant | null {
  const o = wireObject(value);
  const device = wireObject(o?.device);
  const users = wireObject(o?.users);
  const baseline = parseDomainRevision(o?.baseline);
  if (!o || !device || !users || !baseline || !deviceId(device.id) || !deviceName(device.name) || !domainTag(device.slot) ||
      !deviceRole(device.role) || !portNumber(o.port) || !userName(users.tunnel) || !userName(users.editor) || !userName(users.proxy) ||
      new Set([users.tunnel, users.editor, users.proxy]).size !== 3 || !domainTag(o.enrollment) || !domainUInt(o.epoch) ||
      !domainTag(o.proxyGeneration)) return null;
  return { device: { id: device.id, name: device.name, slot: device.slot, role: device.role }, port: o.port,
    users: { tunnel: users.tunnel, editor: users.editor, proxy: users.proxy }, enrollment: o.enrollment, epoch: o.epoch,
    proxyGeneration: o.proxyGeneration, baseline };
}

export function parseFleet(value: unknown): FleetView | null {
  const o = wireObject(value);
  const route = wireObject(o?.route);
  const domains = wireObject(o?.domains);
  if (!o || !route || !domains || !Array.isArray(o.devices) || o.devices.length > DEVICE_LIMIT || !Array.isArray(o.invites) ||
      o.invites.length > INVITE_LIMIT || (o.activeDevice !== null && !deviceId(o.activeDevice)) || typeof o.activeProven !== "boolean" ||
      (route.state !== "applied" && route.state !== "pending") || !Array.isArray(route.ports) || route.ports.length > DEVICE_LIMIT ||
      !route.ports.every(portNumber) || !domainUInt(domains.revision) || !domainUInt(domains.count) || !domainUInt(o.freeSlots)) return null;
  const devices: DeviceView[] = [];
  for (const [i, raw] of o.devices.entries()) {
    const d = wireObject(raw);
    if (!d || !deviceId(d.id) || !deviceName(d.name) || !domainTag(d.slot) || !portNumber(d.port) || d.priority !== i + 1 ||
        !deviceRole(d.role) || !stateOf(d.state) || !stampOrNull(d.lastHeartbeat) || !stampOrNull(d.lastProof) || typeof d.self !== "boolean") return null;
    devices.push({ id: d.id, name: d.name, slot: d.slot, port: d.port, priority: i + 1, role: d.role, state: d.state,
      lastHeartbeat: d.lastHeartbeat, lastProof: d.lastProof, self: d.self });
  }
  const invites: InviteView[] = [];
  for (const raw of o.invites) {
    const n = wireObject(raw);
    if (!n || !inviteId(n.id) || !deviceName(n.name) || !deviceRole(n.role) || !domainTag(n.slot) || !stamp(n.expiresAt)) return null;
    invites.push({ id: n.id, name: n.name, role: n.role, slot: n.slot, expiresAt: n.expiresAt });
  }
  if (devices.filter((d) => d.self).length > 1 || new Set(devices.map((d) => d.id)).size !== devices.length ||
      (o.activeDevice !== null && !devices.some((d) => d.id === o.activeDevice))) return null;
  return { devices, invites, activeDevice: o.activeDevice as string | null, activeProven: o.activeProven,
    route: { state: route.state, ports: [...route.ports] as number[] },
    domains: { revision: domains.revision, count: domains.count }, freeSlots: o.freeSlots,
    // An older server sends none, and a malformed one is dropped: the field is advice, not authority.
    ...(parseConsumer(o.consumer) && { consumer: parseConsumer(o.consumer)! }) };
}
