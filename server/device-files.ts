import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { protectedDirectory, syncDirectory } from "../src/domain-policy";
import type { KeyFiles, RegistryStore } from "./device-registry";

const STATE_LIMIT = 64 * 1024;
const KEY_LIMIT = 2048;

function readOwned(path: string, limit: number, privateOnly: boolean): string | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.geteuid?.() || (s.mode & (privateOnly ? 0o077 : 0o022)) || s.size > limit) {
      throw new Error("unsafe device file");
    }
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

// The final name always holds a complete file: sshd and the guards read these while they change.
function replaceFile(directory: string, name: string, data: string, mode: number) {
  const temp = join(directory, `.${name}-${randomBytes(8).toString("hex")}`);
  try {
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, data); fchmodSync(fd, mode); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, join(directory, name));
    syncDirectory(directory);
  } finally { rmSync(temp, { force: true }); }
}

export function fileRegistryStore(directory: string, name = "devices.json"): RegistryStore {
  return {
    load() {
      protectedDirectory(directory, true);
      const text = readOwned(join(directory, name), STATE_LIMIT, true);
      return text === undefined ? undefined : JSON.parse(text);
    },
    save(state) {
      protectedDirectory(directory, true);
      const data = JSON.stringify(state);
      if (Buffer.byteLength(data) > STATE_LIMIT) throw new Error("device registry limit");
      replaceFile(directory, name, data, 0o600);
    },
  };
}

// The `restrict` options come from here and the key body is checked base64, so no input can widen them.
export interface SlotKeyFiles { slot: string; forward: { user: string; prefix: string }; epochs: { epoch: number; editor: string; proxy: string }[] }

export function fileKeyFiles(directory: string, slots: readonly SlotKeyFiles[], inviteUser: string | null): KeyFiles {
  const bySlot = new Map(slots.map((s) => [s.slot, s]));
  const of = (slot: string) => {
    const found = bySlot.get(slot);
    if (!found) throw new Error("unknown home slot");
    return found;
  };
  const write = (user: string, lines: readonly string[]) => {
    protectedDirectory(directory);
    const data = lines.join("\n") + "\n";
    if (Buffer.byteLength(data) > KEY_LIMIT) throw new Error("device key limit");
    if (readOwned(join(directory, user), KEY_LIMIT, false) !== data) replaceFile(directory, user, data, 0o644);
  };
  const drop = (user: string) => {
    protectedDirectory(directory);
    rmSync(join(directory, user), { force: true });
  };
  return {
    present: (slot) => !!lstatSync(join(directory, of(slot).forward.user), { throwIfNoEntry: false }),
    bodies() {
      const users = slots.flatMap(({ forward, epochs }) => [forward.user, ...epochs.flatMap((e) => [e.editor, e.proxy])]);
      return new Set(users.flatMap((user) =>
        [...(readOwned(join(directory, user), KEY_LIMIT, false) ?? "").matchAll(/ssh-ed25519 ([A-Za-z0-9+/]{68})/g)].map((m) => m[1]!)));
    },
    install(slot, keys, epoch) {
      const { forward, epochs } = of(slot);
      const roles = epochs.find((e) => e.epoch === epoch);
      if (!roles) throw new Error("no role accounts for this epoch");
      write(roles.editor, [`restrict ssh-ed25519 ${keys.editor}`]);
      write(roles.proxy, [`restrict ssh-ed25519 ${keys.proxy}`]);
      // Last: the tunnel opens only for a Mac whose domain roles already work.
      write(forward.user, [`${forward.prefix}ssh-ed25519 ${keys.tunnel}`]);
    },
    remove(slot) {
      const { forward, epochs } = of(slot);
      drop(forward.user);
      for (const { editor, proxy } of epochs) { drop(editor); drop(proxy); }
      syncDirectory(directory);
    },
    invites(publicKeys) {
      if (inviteUser === null) return;
      if (publicKeys.length) write(inviteUser, publicKeys.map((key) => `restrict ssh-ed25519 ${key}`));
      else if (lstatSync(join(directory, inviteUser), { throwIfNoEntry: false })) { drop(inviteUser); syncDirectory(directory); }
    },
  };
}
