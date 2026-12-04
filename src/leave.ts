import { lstatSync, readFileSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "./config";
import { protectedDirectory, syncDirectory } from "./domain-policy";
import { inviteId } from "./device-protocol";
import { wireObject } from "./domain-wire";
import { DEFAULTS } from "./defaults";
import { claimRun, lockHolder, lockPath, pidAlive, releaseRun } from "./state";

// The files `join` and `run` make in the enrollment folder, and nothing else.
const JOINED = /^((tunnel|editor|proxy)\.key|(runtime|live|join|joined)\.json)$/;
// The temporary names a crash can leave behind.
const LEFTOVER = /^(((tunnel|editor|proxy)\.key|(join|joined)\.json)\.|\.snapshot-)[0-9a-f]+$/;

export type LeaveResult = "left" | "not_joined" | "joining" | "running" | "unsafe_directory";

export const joinLock = (configPath: string) => `${configPath}.join.lock`;
// A dead process, or a lock older than any join can last, no longer counts.
export const claimJoin = (configPath: string) => claimRun(joinLock(configPath), (pid, ageMs) => pidAlive(pid) && ageMs < 10 * 60_000);

// Only leave holds both locks, so the process that holds the run lock is a leave and not a run.
export const leaving = (configPath: string, runHolder: number) => lockHolder(joinLock(configPath)) === runHolder;

const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });

// True only for a folder `join` made. Keys someone made by hand have no such record and are never deleted.
export function joinMade(directory: string): boolean {
  return ["joined.json", "join.json"].some((name) => {
    const path = join(directory, name);
    try { return !!entry(path)?.isFile() && inviteId(wireObject(JSON.parse(readFileSync(path, "utf8")))?.inviteId); } catch { return false; }
  });
}

// Undoes `join` on this Mac, so a revoked Mac can join again. The chosen mode stays: a Mac that was in
// monitor mode comes back in monitor mode.
export function leaveServer(configPath: string, homedir: () => string): LeaveResult {
  const directory = `${configPath}.domains`;
  if (!entry(directory)?.isDirectory() || !joinMade(directory)) return "not_joined";
  // A join under way is about to use these keys.
  if (claimJoin(configPath) !== null) return "joining";
  try {
    // A run that just started has the lock before it has written any state.
    const run = lockPath(configPath);
    if (claimRun(run, (pid, ageMs) => pid > 0 && pidAlive(pid) && ageMs <= DEFAULTS.staleMs) !== null) return "running";
    try { return leaveLocked(configPath, directory, homedir); } finally { releaseRun(run); }
  } finally { releaseRun(joinLock(configPath)); }
}

function leaveLocked(configPath: string, directory: string, homedir: () => string): LeaveResult {
  const metadata = `${configPath}.domains.json`;
  if (!entry(directory)?.isDirectory() || !joinMade(directory)) return "not_joined";
  // lstat: a link whose target is offline is still a config that join did not make.
  const config = entry(configPath);
  if (config) {
    if (!config.isFile()) return "not_joined";
    const loaded = loadConfig(configPath, readFileSync, homedir);
    if (!loaded.ok || loaded.config.keyPath !== join(directory, "tunnel.key")) return "not_joined";
  }
  try { protectedDirectory(directory, true); } catch { return "unsafe_directory"; }
  const names = readdirSync(directory);
  if (!names.every((name) => JOINED.test(name) || LEFTOVER.test(name))) return "unsafe_directory";
  // The config goes first, so nothing uses the keys. The record goes last, so an interrupted leave can be repeated.
  rmSync(configPath, { force: true });
  rmSync(metadata, { force: true });
  const record = (name: string) => name === "joined.json" || name === "join.json";
  for (const name of [...names.filter((n) => !record(n)), ...names.filter(record)]) rmSync(join(directory, name), { force: true });
  rmdirSync(directory);
  syncDirectory(dirname(configPath));
  return "left";
}
