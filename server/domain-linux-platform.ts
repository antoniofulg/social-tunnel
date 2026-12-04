import { spawn, spawnSync } from "node:child_process";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { DIRECT_WITNESS_HELPER } from "./domain-direct-witness";
import { DOMAIN_POLICY_FILE, MAX_ROUTE_PORTS, hashBytes, protectedDirectory } from "../src/domain-policy";
import { INVITE_LIMIT } from "../src/device-protocol";
import { domainDigest, domainTag, domainUInt, wireObject } from "../src/domain-wire";
import { parseManagedDomainSnapshot } from "../src/managed-domains";

export const ROOT = "/etc/social-tunnel-domains";
export const STATE = "/var/lib/social-tunnel-domains";
export const RUN = "/run/social-tunnel-domains";
export const POLICY = "/etc/opt/chrome/policies/managed";
export const STAGING = "/etc/opt/chrome/policies/.social-tunnel-staging";
const recommended = "/etc/opt/chrome/policies/recommended";
export const CHROME = "/opt/google/chrome/chrome";
export const PROGRAM = "/usr/local/bin/st-domains-supervisor";
export const COMMAND = "/usr/local/bin/st-domains-command";
export const SETPRIV = "/usr/bin/setpriv";
const SSHD = "/usr/sbin/sshd";
const SSH_KEEPALIVE = ["-o", "ClientAliveInterval=15", "-o", "ClientAliveCountMax=3"];
const SSH_CONFIG = `${ROOT}/sshd.conf`;
export const SSH_RUN = `${RUN}/sshd`;
export const SSH_SNAPSHOT = `${SSH_RUN}/sshd.conf`;
export const SSH_LAUNCH = `${SSH_RUN}/launch.json`;
const SSH_ENV = { PATH: "/usr/bin:/bin", LC_ALL: "C" };
const CGROUP = "/sys/fs/cgroup";
const UTF8 = new TextDecoder("utf-8", { fatal: true });
export const KEYS = `${ROOT}/keys`;
export const ADMIN_SOCKET = `${RUN}/admin/control.sock`;
export const PROFILE = `${STATE}/chrome`;
export const JOURNAL = `${STATE}/journal`;

export function exact(value: unknown, fields: string) {
  const o = wireObject(value);
  const keys = fields.split(" ");
  return o && Object.keys(o).length === keys.length && keys.every((key) => Object.hasOwn(o, key)) ? o : null;
}

function checkDirectories(path: string) {
  if (realpathSync(path) !== path) throw new Error("redirected protected directory");
  for (;;) {
    const s = lstatSync(path);
    if (!s.isDirectory() || s.uid !== 0 || (s.mode & 0o022)) throw new Error("insecure root directory");
    if (path === "/") return;
    path = dirname(path);
  }
}

function protectedFile(path: string, max: number, privateOnly = false) {
  checkDirectories(dirname(path));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & (privateOnly ? 0o077 : 0o022)) || st.size > max) {
      throw new Error("insecure provisioned file");
    }
    const bytes = readFileSync(fd);
    if (bytes.length !== st.size) throw new Error("provisioned file changed");
    return bytes;
  } finally { closeSync(fd); }
}

function executable(path: string) {
  checkDirectories(dirname(path));
  const info = lstatSync(path);
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o6022) || !(info.mode & 0o001)) throw new Error("insecure executable");
}

const id = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1000 && n < 2 ** 31;
const username = (v: unknown): v is string => typeof v === "string" && /^[a-z_][a-z0-9_-]{0,30}$/.test(v);
const portInRange = (v: unknown): v is number => domainUInt(v) && v >= 1024 && v <= 65535;
export type Account = { user: string; uid: number; gid: number };
function account(raw: unknown): Account {
  const o = exact(raw, "user uid gid");
  if (!o || !username(o.user) || !id(o.uid) || !id(o.gid)) throw new Error("invalid account");
  return { user: o.user, uid: o.uid, gid: o.gid };
}

function invoke(program: string, args: string[], maxBuffer = 16384) {
  const result = spawnSync(program, args, { env: SSH_ENV, timeout: 3000, maxBuffer, encoding: "utf8" });
  if (result.status !== 0) {
    const cause = result.error?.message ?? (result.stderr.trim().split("\n").at(-1) || `status ${result.status ?? result.signal}`);
    throw new Error(`protected check failed: ${program}: ${cause.replace(/[^ -~]/g, "?").slice(0, 160)}`);
  }
  return result.stdout.trimEnd();
}

export const readNextManifestText = () => UTF8.decode(protectedFile(`${ROOT}/enrollment-next.json`, 49152, true));
export const readManifestText = () => UTF8.decode(protectedFile(`${ROOT}/enrollment.json`, 49152, true));

export interface ManifestSlot { slot: string; port: number; forward: Account }
interface EpochRoles { editor: Account; receipt: Account }

// Version 1 enrolls one Mac. Version 2 provisions several slots, each with its own port, forward account
// and role accounts, plus the account a new Mac joins through. Both read into one shape.
export function parseManifest(text: string) {
  const raw: unknown = JSON.parse(text);
  const version = wireObject(raw)?.version;
  const o = version === 2
    ? exact(raw, "version enrollment sshPort chromeSha256 sshdSha256 profile witness probe join slots epochs baseline")
    : exact(raw, "version enrollment proxyPort sshPort chromeSha256 sshdSha256 profile witness forward probe epochs baseline");
  if (!o || (version !== 1 && version !== 2) || !domainTag(o.enrollment) || !portInRange(o.sshPort) ||
      !domainDigest(o.chromeSha256) || !domainDigest(o.sshdSha256) ||
      !Array.isArray(o.epochs) || o.epochs.length < 1 || o.epochs.length > 8) throw new Error("invalid enrollment manifest");
  const profile = account(o.profile), witness = account(o.witness), probe = account(o.probe);
  const rawSlots: unknown = version === 2 ? o.slots : [{ slot: "primary", port: o.proxyPort, forward: o.forward }];
  if (!Array.isArray(rawSlots) || rawSlots.length < 1 || rawSlots.length > MAX_ROUTE_PORTS) throw new Error("invalid home slots");
  const slots = rawSlots.map((entry: unknown): ManifestSlot => {
    const slot = exact(entry, "slot port forward");
    if (!slot || !domainTag(slot.slot) || !portInRange(slot.port) || slot.port === o.sshPort) throw new Error("invalid enrollment manifest");
    return { slot: slot.slot, port: slot.port, forward: account(slot.forward) };
  });
  for (const key of ["slot", "port"] as const) {
    if (new Set(slots.map((s) => s[key])).size !== slots.length) throw new Error("shared home slot");
  }
  const join = version === 2 ? account(o.join) : null;
  const epochs = o.epochs.map((entry: unknown) => {
    const epoch = exact(entry, version === 2 ? "epoch generation roles" : "epoch generation editor receipt");
    if (!epoch || !domainUInt(epoch.epoch) || !domainTag(epoch.generation)) throw new Error("invalid role epoch");
    const rawRoles: unknown = version === 2 ? epoch.roles : [{ editor: epoch.editor, receipt: epoch.receipt }];
    if (!Array.isArray(rawRoles) || rawRoles.length !== slots.length) throw new Error("role epoch does not cover every home slot");
    const roles = rawRoles.map((value: unknown): EpochRoles => {
      const pair = exact(value, "editor receipt");
      return { editor: account(pair?.editor), receipt: account(pair?.receipt) };
    });
    return { epoch: epoch.epoch, generation: epoch.generation, roles };
  });
  for (let i = 1; i < epochs.length; i++) {
    if (epochs[i]!.epoch !== epochs[i - 1]!.epoch + 1) throw new Error("nonconsecutive role epochs");
  }
  if (new Set(epochs.map((e) => e.generation)).size !== epochs.length) throw new Error("reused proxy generation");
  const forwards = slots.map((s) => s.forward);
  const roles = epochs.flatMap((e) => e.roles.flatMap((r) => [r.editor, r.receipt]));
  const accounts = [profile, witness, ...(version === 2 ? [] : forwards), probe, ...(version === 2 ? forwards : []),
    ...(join ? [join] : []), ...roles];
  for (const key of ["user", "uid", "gid"] as const) {
    if (new Set(accounts.map((a) => a[key])).size !== accounts.length) throw new Error("shared protected account");
  }
  const base = exact(o.baseline, "revision domains");
  const snapshot = parseManagedDomainSnapshot(base?.revision, base?.domains);
  if (!snapshot.ok) throw new Error("invalid baseline");
  const first = epochs[0]!;
  const { enrollment, sshPort, chromeSha256, sshdSha256 } = o as { enrollment: string; sshPort: number; chromeSha256: string; sshdSha256: string };
  const baseline = { epoch: first.epoch, proxyGeneration: first.generation, revision: snapshot.snapshot.revision, domains: snapshot.snapshot.domains };
  const primary = slots[0]!;
  // The marker of an installed single-Mac server was bound to exactly this serialization: keep it.
  const binding = hashBytes(JSON.stringify(version === 2
    ? { version, enrollment, sshPort, chromeSha256, sshdSha256, profile, witness, probe, join, slots, epochs, baseline }
    : { enrollment, proxyPort: primary.port, sshPort, chromeSha256, sshdSha256, profile, witness, forward: primary.forward, probe,
        epochs: epochs.map(({ epoch, generation, roles: [pair] }) => ({ epoch, generation, ...pair })), accounts, baseline }));
  return { enrollment, proxyPort: primary.port, sshPort, chromeSha256, sshdSha256, profile, witness, probe, join, slots, epochs, accounts,
    baseline, binding };
}

export const loadManifest = () => parseManifest(readManifestText());

export type Manifest = ReturnType<typeof parseManifest>;
export type Epoch = Manifest["epochs"][number];

// Growing an installed server from one Mac to several may only add: everything already enrolled,
// journaled or pinned must be identical in the new manifest.
// Returns what differs; empty means the new manifest only adds.
export function manifestConflicts(before: Manifest, after: Manifest): string[] {
  const kept = (m: Manifest): Record<string, unknown> => ({
    enrollment: m.enrollment, sshPort: m.sshPort, chromeSha256: m.chromeSha256, sshdSha256: m.sshdSha256, profile: m.profile,
    witness: m.witness, probe: m.probe, baseline: m.baseline, ...(before.join ? { join: m.join } : {}),
    ...Object.fromEntries(before.slots.map((s, i) => [`slot ${i + 1} (must stay ${s.slot}:${s.port})`, m.slots[i] ?? null])),
    epochs: m.epochs.map((e) => [e.epoch, e.generation, e.roles.slice(0, before.slots.length)]),
  });
  const a = kept(before), b = kept(after);
  const differing = Object.keys(a).filter((field) => JSON.stringify(a[field]) !== JSON.stringify(b[field]));
  return differing.length === 0 && after.binding === before.binding ? ["nothing is added"] : differing;
}

function namespace(pid: string | number) { return readlinkSync(`/proc/${pid}/ns/net`); }
const atInitialCgroup = () => statSync("/proc/self/ns/cgroup").ino === 0xeffffffb;
const bootId = () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
function cgroupRoot() {
  return readFileSync("/proc/self/mountinfo", "utf8").split("\n").some((line) => {
    const [locations, type] = line.split(" - ");
    const fields = locations?.split(" ");
    return fields?.[3] === "/" && fields[4] === CGROUP && type?.startsWith("cgroup2 ");
  });
}

function readGuard(m: Manifest) {
  let raw: Buffer;
  try { raw = protectedFile(`${ROOT}/bind-guard.json`, 4096, true); }
  catch { throw new Error("bind exclusion attestation unavailable"); }
  const g = exact(JSON.parse(UTF8.decode(raw)), "version bootId netns cgroupRoot forwardCgroup forwardCgroupId slots");
  const tag = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{16}$/.test(v);
  const tags = new Set<string>();
  const slots = Array.isArray(g?.slots) && g.slots.length === m.slots.length && m.slots.every((slot, i) => {
    const row = exact((g.slots as unknown[])[i], "forwardUid port ipv4Tag ipv6Tag");
    if (!row || row.forwardUid !== slot.forward.uid || row.port !== slot.port || !tag(row.ipv4Tag) || !tag(row.ipv6Tag)) return false;
    tags.add(row.ipv4Tag).add(row.ipv6Tag);
    return true;
  });
  if (!g || g.version !== 2 || !slots || tags.size !== m.slots.length * 2 || g.bootId !== bootId() || g.netns !== namespace("self") || g.cgroupRoot !== String(statSync(CGROUP, { bigint: true }).ino) ||
      typeof g.forwardCgroup !== "string" || !/^\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(g.forwardCgroup) ||
      g.forwardCgroup.split("/").some((v) => v === "." || v === "..") || !atInitialCgroup() || !cgroupRoot() ||
      g.forwardCgroupId !== String(statSync(`${CGROUP}${g.forwardCgroup}`, { bigint: true }).ino)) {
    throw new Error("bind exclusion attestation absent or invalid for this boot and namespace");
  }
  const ephemeral = readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/).map(Number);
  if (ephemeral.length !== 2 || ephemeral.some((v) => !portInRange(v)) ||
      m.slots.some(({ port }) => port >= ephemeral[0]! && port <= ephemeral[1]!)) {
    throw new Error("protected forward port overlaps ephemeral assignment");
  }
  return { cgroup: g.forwardCgroup, raw };
}

// This entrypoint is for the host provisioner, not the service process. The
// provisioner reviews the translated programs and supplies their known tags.
// A private cgroup-namespace root elsewhere in the hierarchy is not enough.
// Each slot has its own pair of programs, compiled from one template with that slot's port and UID.
export function inspectBindHooks(m: Manifest, forwardCgroup: string, tagPairs: readonly (readonly [string, string])[]) {
  executable(SETPRIV);
  executable(PROGRAM);
  if (!atInitialCgroup() || !cgroupRoot() || !/^\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(forwardCgroup) ||
      forwardCgroup.split("/").some((v) => v === "." || v === "..")) throw new Error("initial cgroup-v2 root and dedicated sshd cgroup required");
  const path = `${CGROUP}${forwardCgroup}`;
  checkDirectories(path);
  const tool = "/usr/sbin/bpftool";
  executable(tool);
  const attachments: unknown = JSON.parse(invoke(tool, ["-j", "cgroup", "show", CGROUP]));
  if (!Array.isArray(attachments)) throw new Error("invalid kernel hook report");
  const records = attachments.map(wireObject);
  if (tagPairs.length !== m.slots.length) throw new Error("expected one reviewed BPF tag pair per home slot");
  for (const [family, index] of [["inet4_bind", 0], ["inet6_bind", 1]] as const) {
    checkBindAttachments(records, family, tagPairs.map((pair) => pair[index]), (id) => {
      const info: unknown = JSON.parse(invoke(tool, ["-j", "prog", "show", "id", String(id)]));
      return wireObject(Array.isArray(info) && info.length === 1 ? info[0] : info);
    });
  }
  for (const slot of m.slots) invoke(SETPRIV, [...dropped(m.probe), PROGRAM, "bind-probe", String(slot.port)]);
  return { version: 2, bootId: bootId(), netns: namespace("self"), cgroupRoot: String(statSync(CGROUP, { bigint: true }).ino),
    forwardCgroup, forwardCgroupId: String(statSync(path, { bigint: true }).ino),
    slots: m.slots.map((slot, i) => ({ forwardUid: slot.forward.uid, port: slot.port, ipv4Tag: tagPairs[i]![0], ipv6Tag: tagPairs[i]![1] })) };
}

// Root must hold exactly the reviewed programs for this family: one per slot, no strangers.
// In multi mode every program on the path runs and any deny wins, so several slots stay independent and a
// descendant slice with its own bind policy cannot escape. A single program may also have no flag.
export function checkBindAttachments(records: readonly (Record<string, unknown> | null)[], family: "inet4_bind" | "inet6_bind",
  tags: readonly string[], program: (id: number) => Record<string, unknown> | null) {
  if (tags.some((tag) => !/^[0-9a-f]{16}$/.test(tag)) || new Set(tags).size !== tags.length) throw new Error("expected reviewed BPF tag");
  const matching = records.filter((row) => row?.attach_type === family || row?.attach_type === `cgroup_${family}`);
  const flag = ({ attach_flags: flags }: Record<string, unknown>) => flags === "multi" || Array.isArray(flags) && flags.length === 1 && flags[0] === "multi"
    ? "multi" : flags === "" || Array.isArray(flags) && flags.length === 0 ? "none" : "other";
  if (matching.length !== tags.length || matching.some((row) => !row || !domainUInt(row.id) || row.id === 0 ||
      !(flag(row) === "multi" || tags.length === 1 && flag(row) === "none"))) throw new Error(`missing root ${family} attachment`);
  const found = new Set<string>();
  for (const row of matching) {
    const record = program(row!.id as number);
    if (typeof record?.tag !== "string" || !tags.includes(record.tag) || record.type !== "cgroup_sock_addr" ||
        Array.isArray(record.map_ids) && record.map_ids.length) throw new Error(`unreviewed or mutable ${family} bind guard`);
    found.add(record.tag);
  }
  if (found.size !== tags.length) throw new Error(`unreviewed or mutable ${family} bind guard`);
}

const sshAccounts = (m: Manifest) => [...m.slots.map((s) => s.forward), ...(m.join ? [m.join] : []),
  ...m.epochs.flatMap((e) => e.roles.flatMap((r) => [r.editor, r.receipt]))];

function accountRestrictions(m: Manifest) {
  const passwd = protectedFile("/etc/passwd", 65536).toString().trim().split("\n").map((l) => l.split(":"));
  const groups = protectedFile("/etc/group", 65536).toString().trim().split("\n").map((l) => l.split(":"));
  for (const a of m.accounts) {
    const matches = passwd.filter((row) => row[0] === a.user || row[2] === String(a.uid) || row[3] === String(a.gid));
    const row = matches[0];
    const group = groups.filter((entry) => entry[2] === String(a.gid));
    if (matches.length !== 1 || row?.[0] !== a.user || row[2] !== String(a.uid) || row[3] !== String(a.gid) ||
        group.length !== 1 || group[0]?.[3] !== "" || groups.some((entry) => entry[3]?.split(",").includes(a.user))) throw new Error("role UID or group is not dedicated");
    if (sshAccounts(m).includes(a) && (row[5] !== "/var/empty" || row[6] !== "/bin/sh")) {
      throw new Error("unsupported SSH account home or shell");
    }
  }
  checkDirectories("/var/empty");
  if (readdirSync("/var/empty").length !== 0) throw new Error("SSH account home is not empty");
}

export function dropped(a: Account) { return [`--reuid=${a.uid}`, `--regid=${a.gid}`, "--clear-groups", "--no-new-privs", "--"]; }
export const roleDirectory = (user: string) => `${RUN}/${user}`;

export const readSshConfig = () => protectedFile(SSH_CONFIG, 65536, true);

function sshSettings(m: Manifest, config: string) {
  const cfg = UTF8.decode(protectedFile(config, 65536, true));
  const authorities = sshAccounts(m);
  const globalOptions = new Set(("port listenaddress pidfile hostkey authorizedkeysfile allowusers authenticationmethods " +
    "pubkeyauthentication passwordauthentication kbdinteractiveauthentication permitrootlogin permitemptypasswords usepam " +
    "permittty x11forwarding allowagentforwarding allowstreamlocalforwarding permituserenvironment permituserrc gatewayports " +
    "permitopen permitlisten allowtcpforwarding maxsessions strictmodes").split(" "));
  const matchOptions = new Set(["maxsessions", "allowtcpforwarding", "permitlisten", "forcecommand", "disableforwarding"]);
  let options = globalOptions;
  for (const line of cfg.split("\n")) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    const entry = /^match\s+user\s+([a-z_][a-z0-9_-]*)\s*(?:#.*)?$/i.exec(text);
    if (entry && authorities.some((a) => a.user === entry[1])) options = matchOptions;
    else if (!options.has(/^([a-z][a-z0-9]*)\s+\S/i.exec(text)?.[1]?.toLowerCase() ?? "")) throw new Error("unsupported managed SSH directive");
  }
  invoke(SSHD, ["-t", "-f", config, ...SSH_KEEPALIVE]);
  for (const who of authorities) {
    const n = who.user;
    const slot = m.slots.find((s) => s.forward === who);
    const text = invoke(SSHD, ["-T", "-f", config, ...SSH_KEEPALIVE, "-C", `user=${n},addr=127.0.0.1,host=localhost,laddr=127.0.0.1,lport=${m.sshPort}`]);
    const lines = text.split("\n");
    const expected = ["pubkeyauthentication yes", "authenticationmethods publickey", "passwordauthentication no", "kbdinteractiveauthentication no",
      "permitrootlogin no", "permitemptypasswords no", "usepam no", "permittty no", "x11forwarding no", "allowagentforwarding no", "allowstreamlocalforwarding no",
      "permituserenvironment no", "permituserrc no", "gatewayports no", "permitopen none", "strictmodes yes", `port ${m.sshPort}`, "pidfile none",
      `authorizedkeysfile ${ROOT}/keys/%u`, `forcecommand ${slot ? "/bin/false" : `${COMMAND} ${roleDirectory(n)}/authority.sock`}`,
      ...(slot ? ["maxsessions 0", "disableforwarding no", "allowtcpforwarding remote", `permitlisten 127.0.0.1:${slot.port}`]
        : ["maxsessions 1", "disableforwarding yes", "allowtcpforwarding no", "permitlisten none"]),
    ];
    if (lines.filter((line) => line.startsWith("port ")).length !== 1) throw new Error("ambiguous dedicated SSH port");
    const listeners = lines.filter((line) => line.startsWith("listenaddress "));
    if (!listeners.length || listeners.some((line) => !line.endsWith(`:${m.sshPort}`))) throw new Error("unexpected dedicated SSH listen port");
    const expectedUsers = authorities.map((a) => `allowusers ${a.user}`);
    const actualUsers = lines.filter((line) => line.startsWith("allowusers "));
    if (actualUsers.length !== expectedUsers.length || expectedUsers.some((line) => !actualUsers.includes(line))) {
      throw new Error("ambiguous dedicated SSH users");
    }
    if (!expected.every((line) => lines.includes(line)) || lines.some((line) => /^(subsystem|acceptenv|setenv|match)\b/.test(line))) {
      throw new Error("effective managed SSH restrictions differ");
    }
  }
}

// Pairing and revocation replace these files while the guards run. A file that changed under the read is
// read again; one that is gone is absent. A file that stays wrong is still refused.
function readRoleKey(path: string): string | null {
  for (let attempt = 0; ; attempt++) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return null;
    if ((info.mode & 0o777) !== 0o644) throw new Error("role public key must be readable by sshd's authenticated UID");
    try { return protectedFile(path, 2048).toString(); } catch (error) { if (attempt === 2) throw error; }
  }
}

// Checks every public key file that exists. `required` must exist; an unclaimed slot has none.
function roleKeys(m: Manifest, required: string[]) {
  const keys = new Set<string>();
  for (const who of sshAccounts(m)) {
    const path = `${KEYS}/${who.user}`;
    const text = readRoleKey(path);
    if (text === null) {
      if (required.includes(who.user)) throw new Error("required role public key is missing");
      continue;
    }
    const slot = m.slots.find((s) => s.forward === who);
    for (const key of restrictedKeys(text, slot ? slot.port : null, who === m.join ? INVITE_LIMIT : 1)) {
      if (keys.has(key)) throw new Error("managed roles reuse an SSH key");
      keys.add(key);
    }
  }
}

// `port` is the one remote port a forward key may open. Null is a role key, which may open none.
export const keyPrefix = (port: number | null) => port === null ? "restrict " : `restrict,port-forwarding,permitlisten="127.0.0.1:${port}" `;
export function restrictedKeys(text: string, port: number | null, limit: number): string[] {
  const prefix = keyPrefix(port);
  const lines = text.trim().split("\n");
  if (lines.length > limit) throw new Error("invalid restricted public key");
  return lines.map((line) => {
    const match = /^ssh-ed25519 ([A-Za-z0-9+/]{68})(?: [!-~][ -~]{0,128})?$/.exec(line.slice(prefix.length));
    if (!line.startsWith(prefix) || !match?.[1]) throw new Error("invalid restricted public key");
    return match[1];
  });
}

function stamp(file: string) {
  const s = lstatSync(file, { bigint: true });
  return `${s.dev}:${s.ino}:${s.ctimeNs}`;
}

function sha256File(file: string) {
  const hash = createHash("sha256");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buf = Buffer.allocUnsafe(128 * 1024);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

// Root-local repin after a vetted package update; both executables must still be root-owned.
export function installedPins() {
  executable(CHROME);
  executable(SSHD);
  return { chromeSha256: sha256File(CHROME), sshdSha256: sha256File(SSHD) };
}

function pinExecutable(file: string, expected: string) {
  executable(file);
  const identity = stamp(file);
  const actual = sha256File(file);
  const check = () => {
    if (stamp(file) !== identity) throw new Error("pinned executable changed");
  };
  if (actual !== expected) throw new Error("pinned executable differs");
  check();
  return check;
}

function probeGuard(m: Manifest, guard: ReturnType<typeof readGuard>) {
  for (const { port } of m.slots) {
    if (invoke(SETPRIV, [...dropped(m.probe), PROGRAM, "bind-probe", String(port)]) !== "ipv4-and-ipv6-denied") {
      throw new Error("kernel bind exclusion missing");
    }
  }
  if (!guard.raw.equals(readGuard(m).raw)) throw new Error("bind guard changed");
}

function sshLaunchScope(m: Manifest, guard: ReturnType<typeof readGuard>, cfg: Buffer) {
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  return hashBytes(JSON.stringify([m, readlinkSync("/proc/self/ns/pid"), digest(guard.raw), digest(cfg)]));
}

// Runs only inside the attested service cgroup. Its fixed child inherits both
// cgroup and network namespace; the unit denies namespace changes.
export function guardedSshd(m: Manifest, cfg: Buffer) {
  const checkExecutable = pinExecutable(SSHD, m.sshdSha256);
  for (const file of [COMMAND, SETPRIV, PROGRAM]) executable(file);
  sshSettings(m, SSH_SNAPSHOT);
  const guard = readGuard(m);
  const launcher = proc(process.pid);
  if (!launcher || launcher.uid !== 0 || !launcher.noNewPrivs || launcher.cgroup !== guard.cgroup) {
    throw new Error("dedicated guarded SSH service cgroup required");
  }
  const check = () => {
    checkExecutable();
    if (!cfg.equals(readSshConfig()) || !cfg.equals(protectedFile(SSH_SNAPSHOT, 65536, true))) throw new Error("SSH configuration changed");
    accountRestrictions(m);
    roleKeys(m, []);
    probeGuard(m, guard);
  };
  const scope = sshLaunchScope(m, guard, cfg);
  return {
    check,
    start() {
      check();
      return spawn(SSHD, ["-D", "-f", SSH_SNAPSHOT, ...SSH_KEEPALIVE], { env: SSH_ENV, stdio: ["ignore", "inherit", "inherit"] });
    },
    evidence(pid: number) {
      const child = proc(pid);
      if (!child || child.uid !== 0 || child.ppid !== process.pid || !child.noNewPrivs || child.cgroup !== guard.cgroup) {
        throw new Error("owned SSH child unavailable");
      }
      return { scope, parent: process.pid, parentStart: launcher.start, pid, start: child.start };
    },
  };
}

function sshMaster(cgroup: string, scope: string) {
  const launch = exact(JSON.parse(UTF8.decode(protectedFile(SSH_LAUNCH, 512, true))), "scope parent parentStart pid start");
  if (!launch || launch.scope !== scope || !domainUInt(launch.parent) || !domainUInt(launch.pid) ||
      launch.parent <= 1 || launch.pid <= 1) return null;
  const parent = proc(launch.parent);
  const child = proc(launch.pid);
  if (parent?.uid !== 0 || !parent.noNewPrivs || parent.start !== launch.parentStart || parent.cgroup !== cgroup ||
      child?.uid !== 0 || !child.noNewPrivs || child.start !== launch.start || child.ppid !== launch.parent || child.cgroup !== cgroup) return null;
  return `${launch.pid}:${child.start}`;
}

const LEGACY_POLICY_FILE = "agentes-meta-proxy.json";
const legacyPolicy = /^\s*\{\s*"ProxySettings"\s*:\s*\{\s*"ProxyMode"\s*:\s*"pac_script"\s*,\s*"ProxyPacUrl"\s*:\s*"data:application\/x-ns-proxy-autoconfig;base64,([A-Za-z0-9+/]+={0,2})"\s*,\s*"ProxyPacMandatory"\s*:\s*true\s*\}\s*\}\s*$/;

function verifyLegacyPolicy(bytes: string, home: unknown) {
  if (/[^\t\r\n -~]/.test(bytes)) throw new Error("unsupported legacy Chrome policy");
  const encoded = legacyPolicy.exec(bytes)?.[1];
  if (!encoded) throw new Error("unsupported legacy Chrome policy");
  const data = Buffer.from(encoded, "base64");
  if (data.toString("base64") !== encoded) throw new Error("invalid legacy PAC encoding");
  let decoded: string;
  try { decoded = UTF8.decode(data); } catch { throw new Error("invalid legacy PAC encoding"); }
  const lines = decoded.trim().split(/\r?\n/).map((line) => line.trim());
  const list = /^var d = (\[[^\]]*\]);$/.exec(lines[2] ?? "")?.[1];
  if (!list || lines.length !== 7 || lines[0] !== "function FindProxyForURL(url, host) {" ||
      lines[1] !== "host = host.toLowerCase();" || lines[3] !== "for (var i = 0; i < d.length; i++)" ||
      lines[4] !== 'if (host == d[i] || dnsDomainIs(host, "." + d[i])) return "PROXY 127.0.0.1:8888";' ||
      lines[5] !== 'return "DIRECT";' || lines[6] !== "}") throw new Error("unsupported legacy PAC");
  let names: unknown;
  try { names = JSON.parse(list); } catch { throw new Error("invalid legacy domain list"); }
  const server = parseManagedDomainSnapshot(0, names);
  const mac = parseManagedDomainSnapshot(0, home);
  if (!server.ok || !mac.ok || !Array.isArray(names) || names.some((name) => typeof name !== "string" || !server.snapshot.domains.includes(name))) {
    throw new Error("invalid legacy domain list");
  }
  const domains = server.snapshot.domains;
  if (domains.length !== mac.snapshot.domains.length || domains.some((name, index) => name !== mac.snapshot.domains[index])) {
    throw new Error("legacy policy and Mac domain lists differ");
  }
  return { domains: domains.length, policySha256: hashBytes(bytes) };
}

export function inspectLegacyPolicy(home: unknown) {
  checkPolicyScope(LEGACY_POLICY_FILE);
  return verifyLegacyPolicy(protectedFile(`${POLICY}/${LEGACY_POLICY_FILE}`, 64 * 1024).toString("utf8"), home);
}

function checkPolicyScope(expected: typeof DOMAIN_POLICY_FILE | typeof LEGACY_POLICY_FILE) {
  checkDirectories(POLICY);
  const entries = readdirSync(POLICY);
  if (entries.some((name) => name !== expected) || lstatSync(recommended, { throwIfNoEntry: false }) &&
      (checkDirectories(recommended), readdirSync(recommended).length > 0)) throw new Error("competing Chrome policy sources");
}

export function policyScope() {
  checkPolicyScope(DOMAIN_POLICY_FILE);
}

// No effective BPF capabilities are needed by the service. Root's boot-scoped
// attestation identifies the enforcing host hooks; a real unprivileged bind
// must additionally be refused by the kernel, not by an already occupied port.
export function guardedPlatform(m: Manifest, staging: boolean) {
  if (process.platform !== "linux" || process.geteuid?.() !== 0) throw new Error("Linux local root required");
  executable(SETPRIV);
  executable(PROGRAM);
  const g = readGuard(m);
  probeGuard(m, g);
  for (const file of [COMMAND, DIRECT_WITNESS_HELPER]) executable(file);
  pinExecutable(CHROME, m.chromeSha256);
  pinExecutable(SSHD, m.sshdSha256);
  accountRestrictions(m);
  const ssh = readSshConfig();
  if (staging) sshSettings(m, SSH_CONFIG);
  const scope = sshLaunchScope(m, g, ssh);
  roleKeys(m, []);
  for (const dir of [ROOT, STATE, RUN, dirname(ADMIN_SOCKET), JOURNAL, STAGING]) checkDirectories(dir);
  for (const dir of [dirname(ADMIN_SOCKET), JOURNAL, STAGING]) protectedDirectory(dir, true);
  const profile = lstatSync(PROFILE);
  if (!profile.isDirectory() || profile.uid !== m.profile.uid || profile.gid !== m.profile.gid || (profile.mode & 0o777) !== 0o700) {
    throw new Error("Chrome profile is not dedicated");
  }
  for (const who of [...(m.join ? [m.join] : []), ...m.epochs.flatMap((e) => e.roles.flatMap((r) => [r.editor, r.receipt]))]) {
    const d = protectedDirectory(roleDirectory(who.user));
    if (d.uid !== 0 || d.gid !== who.gid || (d.mode & 0o777) !== 0o710) throw new Error("unsafe SSH role directory");
  }
  policyScope();
  return {
    evict: (accounts: readonly Account[]) => endSessions(g.cgroup, accounts),
    profileIdentity: `${profile.dev}:${profile.ino}`,
    probe() {
      probeGuard(m, g);
      if (!readSshConfig().equals(ssh)) throw new Error("SSH configuration changed");
      accountRestrictions(m);
    },
    requireRole(who: Account) { roleKeys(m, [who.user]); },
    // The root-only launch record already binds the attested network namespace.
    // Do not read the higher-capability sshd master's procfs namespace or exe links.
    forwardIdentity({ port, forward }: ManifestSlot) {
      try {
        const master = sshMaster(g.cgroup, scope);
        if (!master) return null;
        const hex = port.toString(16).toUpperCase().padStart(4, "0");
        const listeners = ["tcp", "tcp6"].flatMap((file) => readFileSync(`/proc/net/${file}`, "utf8").trim().split("\n").slice(1)
          .map((line) => line.trim().split(/\s+/)).filter((cols) => cols[3] === "0A" && cols[1]?.endsWith(`:${hex}`)));
        const socket = listeners[0];
        if (listeners.length !== 1 || !socket || socket[1] !== `0100007F:${hex}` || socket[7] !== String(forward.uid) || !/^\d+$/.test(socket[9] ?? "")) return null;
        // The attached host guard grants this UID only in the fixed sshd cgroup.
        // This is a listener identity, not the exclusion mechanism.
        return master === sshMaster(g.cgroup, scope) ? `${master}:${socket[9]}` : null;
      } catch { /* absent or unobservable means not enrolled */ }
      return null;
    },
  };
}

// Ends sessions sshd already admitted for these accounts. Only processes in the attested sshd leaf
// are touched, so a colliding UID elsewhere is never signalled.
export function endSessions(cgroup: string, accounts: readonly Account[]): void {
  const uids = new Set(accounts.map((a) => a.uid));
  for (const pid of readdirSync("/proc")) {
    if (!/^[1-9]\d*$/.test(pid)) continue;
    const p = proc(pid);
    if (!p || !uids.has(p.uid) || p.cgroup !== cgroup) continue;
    try { process.kill(Number(pid), "SIGKILL"); } catch { /* already gone */ }
  }
}

export function proc(pid: string | number, readExecutable = false) {
  try {
    const dir = `/proc/${pid}`;
    const stat = readFileSync(`${dir}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    const start = fields[19];
    if (!start || !/^\d+$/.test(start) || /[XZ]/.test(fields[0] ?? "")) return null;
    const status = readFileSync(`${dir}/status`, "utf8");
    const uid = Number(/^Uid:\s+\d+\s+(\d+)/m.exec(status)?.[1]);
    const cgroup = /^0::(\S+)$/m.exec(readFileSync(`${dir}/cgroup`, "utf8"))?.[1];
    let exe: string | undefined;
    if (readExecutable) {
      try { exe = readlinkSync(`${dir}/exe`); } catch { /* credential transition can restrict procfs links */ }
    }
    return { uid, cgroup, exe, start, ppid: Number(fields[1]),
      noNewPrivs: /^NoNewPrivs:\s+1$/m.test(status) };
  } catch { return null; }
}
