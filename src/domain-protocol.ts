export const DOMAIN_REQUEST_LIMIT = 4096;
export const DOMAIN_RESPONSE_LIMIT = 96 * 1024;
export const DOMAIN_COMMAND_UNAVAILABLE = 75;
// The position of a verb is its byte on the role socket: append only.
export const DOMAIN_COMMANDS = Object.freeze({
  inspect: "domains-v1 inspect", add: "domains-v1 add", remove: "domains-v1 remove",
  begin: "domains-v1 begin", receipt: "domains-v1 receipt", attest: "domains-v1 attest",
  reconcile: "domains-v1 reconcile",
  status: "devices-v1 status", heartbeat: "devices-v1 heartbeat", invite: "devices-v1 invite",
  promote: "devices-v1 promote", revoke: "devices-v1 revoke", join: "devices-v1 join",
});
export type DomainVerb = keyof typeof DOMAIN_COMMANDS;
export const DOMAIN_VERBS = Object.freeze(Object.keys(DOMAIN_COMMANDS) as DomainVerb[]);
export type DeviceVerb = "status" | "heartbeat" | "invite" | "promote" | "revoke" | "join";

// One table for both ends. A joiner holds only an invite, so it can do nothing but join.
export type DomainRole = "editor" | "proxy" | "joiner";
export const ROLE_VERBS: Readonly<Record<DomainRole, ReadonlySet<DomainVerb>>> = Object.freeze({
  editor: new Set<DomainVerb>(["inspect", "add", "remove", "reconcile", "status", "heartbeat", "invite", "promote", "revoke"]),
  proxy: new Set<DomainVerb>(["inspect", "begin", "receipt", "attest"]),
  joiner: new Set<DomainVerb>(["join"]),
});
const DEVICE_VERBS: ReadonlySet<DomainVerb> = new Set(["status", "heartbeat", "invite", "promote", "revoke", "join"]);
export const isDeviceVerb = (verb: DomainVerb): verb is DeviceVerb => DEVICE_VERBS.has(verb);
