import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { DeviceMode } from "./device-protocol";

// `active` holds the tunnel. `monitor` never asks the server for a forward, so a Mac away from home
// cannot carry the server's traffic. Kept beside the config, under its own name so two configs never share a mode, and not in it: switching mode must not look
// like a changed enrollment.
export const modePath = (configPath: string) => `${configPath}.mode.json`;

// No file is a Mac that never chose: active, as before modes existed. A file that cannot be trusted
// is monitor: the mode that forwards nothing.
export function readMode(configPath: string): DeviceMode {
  try {
    const fd = openSync(modePath(configPath), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== process.geteuid?.() || (info.mode & 0o022) || info.size > 256) return "monitor";
      const o = JSON.parse(readFileSync(fd, "utf8"));
      return o?.version === 1 && o.mode === "active" ? "active" : "monitor";
    } finally { closeSync(fd); }
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "active" : "monitor";
  }
}

export function writeMode(configPath: string, mode: DeviceMode): void {
  const path = modePath(configPath);
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ version: 1, mode }) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}
