import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { utils } from "ssh2";
import { loadConfig } from "./config";
import { deviceFailure, wireDeviceFailure, type DeviceFailure } from "./device-cli";
import { decodeInviteCode, generateDeviceKey, inviteCredential, inviteId, parseJoinGrant, type DeviceMode, type JoinGrant } from "./device-protocol";
import { captureDomainSelection, enrollmentBinding, managedKeyFingerprint } from "./domain-enrollment";
import { protectedDirectory, syncDirectory } from "./domain-policy";
import { domainRoleClient, wireObject } from "./domain-wire";
import { EXIT } from "./defaults";
import { modePath, readMode, writeMode } from "./mode";
import { claimJoin, joinLock } from "./leave";
import { pidAlive, readState, releaseRun, statePath } from "./state";
import { isLiveRun } from "./status";

type JoinFailure = DeviceFailure | { ok: false; code: "already_configured" | "unsafe_directory" | "not_ready" | "invalid_code" | "running"; message: string; exit: number };
export type JoinResult = { ok: true; grant: JoinGrant; server: { host: string; port: number; hostKey: string } } | JoinFailure;

const refuse = (code: "already_configured" | "unsafe_directory" | "not_ready" | "invalid_code" | "running", message: string, exit: number = EXIT.usage): JoinFailure =>
  ({ ok: false, code, message, exit });

const ROLES = ["tunnel", "editor", "proxy"] as const;
// Answers that mean the server looked at the request and recorded nothing.
const REFUSED = new Set(["invite_invalid", "unauthorized", "host_key_mismatch", "invalid_request", "unsupported"]);
const exists = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });

function create(path: string, data: string | Buffer) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}

function replace(path: string, data: string | Buffer) {
  const temp = `${path}.${randomBytes(8).toString("hex")}`;
  try { create(temp, data); renameSync(temp, path); } finally { rmSync(temp, { force: true }); }
}

function publicBody(key: Buffer): string | null {
  const parsed = utils.parseKey(key);
  return parsed instanceof Error || Array.isArray(parsed) || !parsed.isPrivateKey() ? null : parsed.getPublicSSH().toString("base64");
}

// This Mac's three keys, made here and never sent. A join that was interrupted keeps its keys, because
// the server may already have recorded them; a different invite starts over.
// `sent`: an earlier try of this same invite sent these keys and never learned what the server did.
function prepareKeys(directory: string, invite: string) {
  let sent = false;
  const marker = join(directory, "join.json");
  if (exists(directory)) {
    // Before anything in it is read or removed.
    protectedDirectory(directory, true);
    let record: Record<string, unknown> | null = null;
    try { record = wireObject(JSON.parse(readFileSync(marker, "utf8"))); } catch {}
    const started = record?.inviteId;
    sent = started === invite && record?.sent === true;
    // The server accepted these keys, or may have: their reply never came. Only the same invite
    // continues; anything else waits until the user runs leave.
    if ((exists(join(directory, "joined.json")) || record?.sent === true) && started !== invite) {
      throw new Error("an earlier join is still there; run leave first");
    }
    // Only a directory this command made, for an enrollment that never finished, is ever cleared.
    // Empty: a join stopped before it wrote anything.
    if (!inviteId(started) && readdirSync(directory).length > 0) throw new Error("an enrollment directory is already there");
    if (started !== invite) for (const role of ROLES) rmSync(join(directory, `${role}.key`), { force: true });
  } else mkdirSync(directory, { mode: 0o700 });
  protectedDirectory(directory, true);
  if (!sent) replace(marker, JSON.stringify({ version: 1, inviteId: invite }));
  const key = (role: (typeof ROLES)[number]) => {
    const path = join(directory, `${role}.key`);
    if (exists(path)) {
      const info = lstatSync(path);
      if (!info.isFile() || info.uid !== process.geteuid?.() || (info.mode & 0o777) !== 0o600) throw new Error("unsafe key file");
      const kept = readFileSync(path);
      // A key cut short by a crash was never sent, so a new one takes its place.
      if (publicBody(kept)) return kept;
      rmSync(path);
    }
    const fresh = generateDeviceKey();
    if (publicBody(fresh.private) !== fresh.body) throw new Error("the generated key could not be read back");
    replace(path, fresh.private);
    return fresh.private;
  };
  const keys = { tunnel: key("tunnel"), editor: key("editor"), proxy: key("proxy") };
  syncDirectory(directory);
  return { keys, sent };
}

// Puts back the domain file this join replaced, with the access it had.
function restoreFile(path: string): () => void {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return () => rmSync(path, { force: true });
  if (!info.isFile()) throw new Error(`${path} is not a plain file`);
  const before = readFileSync(path);
  return () => { replace(path, before); chmodSync(path, info.mode & 0o777); };
}

// By meaning and not by bytes: a mode file that was not trusted meant monitor, and must not come back trusted.
function restoreMode(configPath: string): () => void {
  if (!exists(modePath(configPath))) return () => rmSync(modePath(configPath), { force: true });
  const before = readMode(configPath);
  return () => writeMode(configPath, before);
}

export async function joinServer(text: string, configPath: string, options: {
  homedir: () => string; timeoutMs?: number; mode?: DeviceMode;
}): Promise<JoinResult> {
  const decoded = decodeInviteCode(text);
  if (!decoded) return refuse("invalid_code", "That is not a complete invite code.");
  const code = decoded;
  const already = () => refuse("already_configured", `${configPath} already exists. This Mac is set up; a join never replaces that. Run leave first to remove it.`);
  const metadata = `${configPath}.domains.json`;
  const directory = `${configPath}.domains`;
  if (exists(configPath)) return already();
  try {
    mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
    protectedDirectory(dirname(configPath));
  } catch (err) {
    return refuse("unsafe_directory", `This Mac's enrollment files cannot be created beside ${configPath}: ${err instanceof Error ? err.message : "unknown error"}`);
  }
  // One join at a time: a second one would replace the keys the first one just sent.
  try {
    if (claimJoin(configPath) !== null) {
      return refuse("running", "Another join is running on this Mac. Wait for it to finish.");
    }
  } catch { return refuse("unsafe_directory", `This Mac's enrollment files cannot be created beside ${configPath}`); }
  try { return await joinLocked(); } finally { releaseRun(joinLock(configPath)); }

  async function joinLocked(): Promise<JoinResult> {
  if (exists(configPath)) return already();
  let keys: ReturnType<typeof prepareKeys>["keys"];
  let sentBefore: boolean;
  const marker = (sent: boolean) => {
    replace(join(directory, "join.json"), JSON.stringify({ version: 1, inviteId: code.inviteId, ...(sent && { sent }) }));
    syncDirectory(directory);
  };
  try {
    ({ keys, sent: sentBefore } = prepareKeys(directory, code.inviteId));
  } catch (err) {
    return refuse("unsafe_directory", `This Mac's enrollment files cannot be created beside ${configPath}: ${err instanceof Error ? err.message : "unknown error"}`);
  }
  const invite = inviteCredential(code.secret);
  try {
    const client = domainRoleClient("joiner", { host: code.host, port: code.port, user: code.user, hostKey: code.hostKey, key: invite.key },
      options.timeoutMs);
    const bodies = { tunnel: publicBody(keys.tunnel), editor: publicBody(keys.editor), proxy: publicBody(keys.proxy) };
    // The marker comes just before the keys leave: from there the server may hold them even if no reply
    // comes, while a server that was never reached blocks nothing.
    const reply = await client.device("join", { inviteId: code.inviteId, proof: invite.proof, keys: bodies }, () => marker(true));
    if (!reply.ok) {
      // A plain refusal of the first try means the server kept nothing. After a lost reply it proves nothing.
      if (!sentBefore && REFUSED.has(reply.code)) marker(false);
      return reply.code === "unauthorized" ? deviceFailure("invite_invalid") : wireDeviceFailure(reply.code);
    }
    // The permanent record that leave needs before it deletes anything here. First, so a crash cannot skip it.
    replace(join(directory, "joined.json"), JSON.stringify({ version: 1, inviteId: code.inviteId }));
    const grant = parseJoinGrant(reply.value);
    if (!grant || grant.enrollment !== code.enrollment) return deviceFailure("unavailable");
    const domains = [...grant.baseline.domains];
    if (domains.length === 0) {
      return refuse("not_ready", "The server has no domains yet. Add one from an enrolled Mac, then run the same join again.", EXIT.down);
    }
    const server = { host: code.host, port: code.port, hostKey: code.hostKey };
    const configText = JSON.stringify({ version: 1, server: { host: code.host, port: code.port, user: grant.users.tunnel, hostKey: code.hostKey },
      remotePort: grant.port, keyPath: join(directory, "tunnel.key"), domains }, null, 2) + "\n";
    const loaded = loadConfig(configPath, () => Buffer.from(configText), options.homedir);
    if (!loaded.ok) return deviceFailure("unavailable");
    const role = (name: "editor" | "proxy") => ({ user: grant.users[name], fingerprint: managedKeyFingerprint(keys[name]) });
    // Both come before the config, so a config never works without them. If the config cannot be
    // written they go back to what they were.
    const undos = [...(options.mode ? [restoreMode(configPath)] : []), restoreFile(metadata)];
    // The config is the commit point. link() refuses to replace a config that appeared meanwhile.
    const temp = `${configPath}.${randomBytes(8).toString("hex")}`;
    let committed = false;
    try {
      replace(metadata, JSON.stringify({ version: 1, enrollment: grant.enrollment, epoch: grant.epoch, proxyGeneration: grant.proxyGeneration,
        binding: enrollmentBinding(configPath, loaded.config), tunnelKey: managedKeyFingerprint(keys.tunnel),
        editor: role("editor"), proxy: role("proxy"), baseline: { revision: grant.baseline.revision, domains } }));
      if (options.mode) writeMode(configPath, options.mode);
      create(temp, configText);
      try { linkSync(temp, configPath); } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return already();
        throw err;
      }
      committed = true;
    } finally {
      rmSync(temp, { force: true });
      // Each on its own, the mode first: a Mac must not be left active because a domain file could not be written.
      if (!committed) for (const undo of undos) try { undo(); } catch {}
    }
    syncDirectory(dirname(configPath));
    rmSync(join(directory, "join.json"), { force: true });
    // A run that stopped for this server's old key would still be reported; the code just pinned the new one.
    const old = readState(statePath(configPath));
    if (old && !isLiveRun(old, pidAlive, Date.now()) && old.server.host === server.host && old.server.port === server.port) {
      rmSync(statePath(configPath), { force: true });
    }
    if (!captureDomainSelection(configPath, options.homedir)?.enrollment) return deviceFailure("unavailable");
    return { ok: true, grant, server };
  } finally {
    invite.key.fill(0);
    code.secret.fill(0);
    for (const role of ROLES) keys[role].fill(0);
  }
  }
}
