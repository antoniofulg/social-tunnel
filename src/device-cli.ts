import { decodeInviteCode, deviceId, deviceName, encodeInviteCode, inviteCredential, inviteId, INVITE_TTL, newInviteSecret, parseFleet,
  type DeviceMode, type DeviceRole, type DeviceView, type FleetView } from "./device-protocol";
import { EXIT } from "./defaults";
import type { Config } from "./config";
import { domainTag, domainUInt, wireObject, type DeviceClient, type WireError, type WireResult } from "./domain-wire";

export type DeviceAction = { kind: "list" } | { kind: "promote" | "revoke"; id: string } |
  { kind: "invite"; name: string; role: DeviceRole; ttlMs: number };

export type DeviceCode = "invalid_name" | "invalid_device" | "unknown_device" | "last_device" | "no_free_slot" | "invite_invalid" |
  "setup_required" | "unauthorized" | "conflict" | "limit" | "unavailable" | "host_key_mismatch";
export type DeviceFailure = { ok: false; code: DeviceCode; message: string; exit: number };

const table: Record<DeviceCode, [message: string, exit: number]> = {
  invalid_name: ["Use a name of 1 to 40 letters, digits, spaces, dots, dashes, apostrophes or parentheses, starting with a letter or digit.", EXIT.usage],
  invalid_device: ["That is not a device id. Run devices list to see them.", EXIT.usage],
  unknown_device: ["No enrolled Mac has that id.", EXIT.usage],
  last_device: ["The last enrolled Mac cannot be revoked.", EXIT.usage],
  no_free_slot: ["Every slot the server provides is taken. Revoke a Mac, or add a slot on the server.", EXIT.usage],
  invite_invalid: ["The server did not accept this invite. It may be expired or already used; make a new one.", EXIT.usage],
  setup_required: ["This server does not manage several Macs. See the multi-Mac section of server/linux/README.md.", EXIT.down],
  unauthorized: ["The server does not accept this Mac's keys. If it was revoked, run leave here and join again with a new invite.", EXIT.down],
  conflict: ["That cannot be done right now. A Mac cannot revoke itself, and an invite waits until the server has applied its route; otherwise read the list again and retry.", EXIT.down],
  limit: ["Too many requests or pending invites. Wait and retry.", EXIT.down],
  unavailable: ["The server's device registry is unavailable.", EXIT.down],
  host_key_mismatch: ["The server's host key does not match the pinned one.", EXIT.hostKeyMismatch],
};
export function deviceFailure(code: DeviceCode): DeviceFailure {
  const [message, exit] = table[code];
  return { ok: false, code, message, exit };
}
export function wireDeviceFailure(code: WireError): DeviceFailure {
  if (code === "unsupported") return deviceFailure("setup_required");
  return deviceFailure(Object.hasOwn(table, code) ? code as DeviceCode : "unavailable");
}

export type FleetResult = { ok: true; fleet: FleetView } | DeviceFailure;
const fleetResult = (reply: WireResult): FleetResult => {
  if (!reply.ok) return wireDeviceFailure(reply.code);
  const fleet = parseFleet(reply.value);
  return fleet ? { ok: true, fleet } : deviceFailure("unavailable");
};
export const queryFleet = async (client: DeviceClient): Promise<FleetResult> => fleetResult(await client.device("status"));

export interface Invite { id: string; name: string; role: DeviceRole; slot: string; port: number; expiresAt: string }
export type DeviceResult = FleetResult | { ok: true; invite: Invite; code: string; joinCommand: string };

export async function deviceAction(action: DeviceAction, client: DeviceClient, server: Config["server"], enrollment: string): Promise<DeviceResult> {
  if (action.kind === "list") return queryFleet(client);
  if (action.kind !== "invite") {
    if (!deviceId(action.id) && !(action.kind === "revoke" && inviteId(action.id))) return deviceFailure("invalid_device");
    return fleetResult(await client.device(action.kind, { deviceId: action.id }));
  }
  if (!deviceName(action.name)) return deviceFailure("invalid_name");
  const secret = newInviteSecret();
  try {
    // Only the public half and a hash leave this Mac. The secret exists in the printed code alone.
    const credential = inviteCredential(secret);
    credential.key.fill(0);
    const reply = await client.device("invite", { name: action.name, role: action.role, ttlMs: action.ttlMs,
      publicKey: credential.publicKey, proofDigest: credential.proofDigest });
    if (!reply.ok) return wireDeviceFailure(reply.code);
    const o = wireObject(reply.value);
    if (!o || !inviteId(o.inviteId) || typeof o.user !== "string" || !domainTag(o.slot) || !domainUInt(o.port) || !domainUInt(o.expiresAt) ||
        o.expiresAt > 8.64e15) return deviceFailure("unavailable");
    const code = encodeInviteCode({ host: server.host, port: server.port, hostKey: server.hostKey, user: o.user, enrollment,
      inviteId: o.inviteId, role: action.role, expiresAt: o.expiresAt, secret });
    // Whatever the server answered, only a code this tool can read back is handed out.
    if (!decodeInviteCode(code)) return deviceFailure("unavailable");
    return { ok: true, code, joinCommand: `SOCIAL_TUNNEL_JOIN_CODE=${code} social-tunnel join`, invite: { id: o.inviteId, name: action.name, role: action.role,
      slot: o.slot, port: o.port, expiresAt: new Date(o.expiresAt).toISOString() } };
  } finally { secret.fill(0); }
}

export function parseTtl(text: string): number | null {
  const match = /^([1-9]\d{0,5})(s|m|h)$/.exec(text);
  if (!match) return null;
  const ms = Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2] as "s" | "m" | "h"];
  return ms >= INVITE_TTL.minMs && ms <= INVITE_TTL.maxMs ? ms : null;
}

// The fleet part of `status --json`. Every key is always present, so a script can rely on the shape.
export function fleetStatus(result: FleetResult | null, mode: DeviceMode, port: number) {
  const fleet = result?.ok ? result.fleet : null;
  const self = fleet?.devices.find((d) => d.self) ?? null;
  const active = fleet?.devices.find((d) => d.id === fleet.activeDevice) ?? null;
  return {
    thisDevice: { id: self?.id ?? null, name: self?.name ?? null, slot: self?.slot ?? null, port, role: self?.role ?? null,
      priority: self?.priority ?? null, state: self?.state ?? null, mode },
    peers: fleet ? fleet.devices.filter((d) => !d.self) : [] as DeviceView[],
    activeRoute: active && fleet ? { deviceId: active.id, name: active.name, port: active.port, proven: fleet.activeProven } : null,
    vps: {
      managed: result !== null, reachable: fleet !== null, error: result && !result.ok ? result.code : null,
      route: fleet?.route ?? null, domains: fleet?.domains ?? null,
    },
  };
}
