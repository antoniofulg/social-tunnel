// The shapes `get_snapshot` and the `snapshot` event carry (app/src-tauri/src/driver.rs, model.rs, status.rs).

export interface Hop {
  hop: string;
  ok: boolean;
  skipped: boolean;
  detail: string;
  fix: string;
}

export interface Doctor {
  exit: number;
  hops: Hop[];
  startedAt: number;
}

export interface DomainRevision {
  revision: number;
  domains: string[];
}

export interface PendingDomain {
  operationId: string;
  operation: "add" | "remove" | "recovery" | "route";
  host: string | null;
  phase: "claimed" | "activating" | "publishing" | "published" | "unconfirmed";
  pendingMayGoDirect: boolean;
  idleOnly?: true;
}

export interface DomainView {
  state: "setup_required" | "ready" | "pending" | "activation_unknown" | "recovery_required" | "applied";
  active: DomainRevision | null;
  pending: PendingDomain | null;
  queueBase?: DomainRevision;
  completedOperationId?: string;
}

export interface DomainEdit {
  operation: "add" | "remove";
  host: string;
  expectedRevision: number;
}

export type DeviceMode = "active" | "monitor";
export type DeviceRole = "primary" | "fallback";

export interface Device {
  id: string;
  name: string;
  slot: string;
  port: number;
  priority: number;
  role: DeviceRole;
  state: "active" | "standby" | "monitor" | "offline";
  lastHeartbeat: string | null;
  lastProof: string | null;
  self: boolean;
}

export interface Fleet {
  devices: Device[];
  invites: { id: string; name: string; role: DeviceRole; slot: string; expiresAt: string }[];
  activeDevice: string | null;
  activeProven: boolean;
  route: { state: "applied" | "pending"; ports: number[] };
  domains: { revision: number; count: number };
  freeSlots: number;
}

export interface Invite {
  code: string;
  joinCommand: string;
  name: string;
  role: DeviceRole;
  port: number;
  expiresAt: string;
}

export interface RunStatus {
  exit: number;
  state: string;
  reason: string | null;
  pid: number | null;
  retryAt: string | null;
  server: { host: string; port: number; user: string | null; hostKey: string | null };
  remotePort: number;
  domains: number;
  allowlist: string[];
  keyPath: string | null;
  configPath: string | null;
  mode?: DeviceMode;
  managedDomains?: DomainView;
}

export type TrayState = "notSetUp" | "idle" | "connected" | "reconnecting" | "disconnected" | "blocked";

export interface Snapshot {
  trayState: TrayState;
  title: string;
  rows: string[];
  statusUnreadable: boolean;
  status: RunStatus | null;
  configPath: string | null;
  domainsScope: number;
  doctor: Doctor | null;
  ownership: "owned" | "external" | null;
  openAtLogin: boolean;
  reduceTransparency: boolean;
  /** A doctor run is in flight (set by the supervisor; absent until it lands). */
  checking?: boolean;
  /** The enrolled Macs at the last successful poll of the server. */
  fleet?: Fleet;
}

export type View = "status" | "server" | "domains" | "devices" | "general" | "setup";
export const TABS = ["status", "server", "domains", "devices", "general"] as const;
export type Tab = (typeof TABS)[number];
