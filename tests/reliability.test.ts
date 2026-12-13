import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp } from "./helpers";

const LINUX = join(import.meta.dir, "../server/linux");
const A = "social-tunnel-domains.service";
const U = "social-tunnel-domains-sshd.service";
const PROVISION = "social-tunnel-domains-provision.service";
const RECOVER = "social-tunnel-domains-recover.service";

// A systemctl that answers from files and records every call that would change a unit.
function systemd(states: Record<string, string> = {}, status = "75") {
  const dir = tmp();
  writeFileSync(join(dir, "systemctl"), `#!/bin/bash
d="${dir}"
state() { cat "$d/state-$1" 2>/dev/null || echo inactive; }
unit="\${@: -1}"
case "$1" in
  is-failed) [[ $(state "$unit") == failed ]] ;;
  is-active) [[ -e $d/broken ]] && exit 4; s=$(state "$unit"); [[ " $* " == *" --quiet "* ]] || echo "$s"; [[ $s == active ]] ;;
  show) cat "$d/status" ;;
  reset-failed|start) echo "$1 $unit" >> "$d/calls"; [[ $1 != start ]] || cat "$d/after-start" > "$d/state-$unit" ;;
  *) echo "unexpected systemctl $*" >> "$d/calls"; exit 64 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(dir, "pgrep"), `#!/bin/bash\n[[ -e "${dir}/reprovisioning" ]]\n`, { mode: 0o755 });
  const set = (unit: string, state: string) => writeFileSync(join(dir, `state-${unit}`), state);
  for (const [unit, state] of Object.entries({ [A]: "failed", [U]: "active", ...states })) set(unit, state);
  writeFileSync(join(dir, "status"), status);
  writeFileSync(join(dir, "after-start"), "active");
  writeFileSync(join(dir, "calls"), "");
  const calls = () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean);
  return { dir, set, calls, clear: () => writeFileSync(join(dir, "calls"), "") };
}

function watchdog(sys: ReturnType<typeof systemd>, now: number, inhibit = false) {
  const flag = join(sys.dir, "inhibited");
  if (inhibit) writeFileSync(flag, "");
  const out = Bun.spawnSync(["bash", join(LINUX, "st-domains-watchdog")], { env: {
    ST_WATCHDOG_PATH: `${sys.dir}:/usr/bin:/bin`, ST_WATCHDOG_STATE: join(sys.dir, "watchdog-state"), ST_WATCHDOG_INHIBIT: flag, ST_WATCHDOG_NOW: String(now) } });
  return { code: out.exitCode, err: out.stderr.toString() };
}

test("[RT3] the watchdog clears and starts a supervisor that failed with status 75", () => {
  const sys = systemd();
  expect(watchdog(sys, 1_000_000).code).toBe(0);
  expect(sys.calls()).toEqual([`reset-failed ${A}`, `start ${A}`]);
});

test("[RT4] the watchdog starts nothing for another exit status, a stopped ssh unit or a running provision or recovery", () => {
  for (const [states, status] of [
    [{}, "1"], [{}, "0"], [{}, ""],
    [{ [U]: "failed" }, "75"], [{ [U]: "inactive" }, "75"],
    [{ [PROVISION]: "activating" }, "75"], [{ [PROVISION]: "active" }, "75"],
    [{ [RECOVER]: "activating" }, "75"], [{ [RECOVER]: "deactivating" }, "75"],
    [{ [A]: "active" }, "75"], [{ [A]: "inactive" }, "75"],
  ] as const) {
    const sys = systemd(states, status);
    expect([states, status, watchdog(sys, 1_000_000).code]).toEqual([states, status, 0]);
    expect([states, status, sys.calls()]).toEqual([states, status, []]);
  }
});

test("[RT4] the watchdog starts nothing while the provisioning script runs by hand", () => {
  const sys = systemd();
  writeFileSync(join(sys.dir, "reprovisioning"), "");
  expect(watchdog(sys, 1_000_000).code).toBe(0);
  expect(sys.calls()).toEqual([]);
});

test("[RT5] the watchdog starts nothing while the inhibit flag exists", () => {
  const sys = systemd();
  expect(watchdog(sys, 1_000_000, true).code).toBe(0);
  expect(sys.calls()).toEqual([]);
});

test("[RT6] the watchdog waits 5, 15 then 60 minutes, stops at 6 starts a day and resets after 60 minutes active", () => {
  const sys = systemd();
  writeFileSync(join(sys.dir, "after-start"), "failed"); // every start fails again
  const MIN = 60;
  let now = 1_000_000;
  const started = (at: number) => (sys.clear(), watchdog(sys, at), sys.calls().includes(`start ${A}`));
  expect(started(now)).toBe(true); // start 1, at once
  expect(started(now + 5 * MIN - 1)).toBe(false);
  expect(started((now += 5 * MIN))).toBe(true); // start 2 after 5
  expect(started(now + 15 * MIN - 1)).toBe(false);
  expect(started((now += 15 * MIN))).toBe(true); // start 3 after 15
  expect(started(now + 60 * MIN - 1)).toBe(false);
  expect(started((now += 60 * MIN))).toBe(true); // start 4 after 60
  expect(started((now += 60 * MIN))).toBe(true); // start 5
  expect(started((now += 60 * MIN))).toBe(true); // start 6
  expect(started((now += 60 * MIN))).toBe(false); // start 7 inside 24 hours is refused
  expect(statSync(join(sys.dir, "watchdog-state")).mode & 0o777).toBe(0o600);
  expect(started(1_000_000 + 24 * 60 * MIN + 1)).toBe(true); // the first start left the 24-hour window

  // A unit that stays active for 60 minutes earns the short wait again.
  const calm = systemd();
  now = 2_000_000;
  writeFileSync(join(calm.dir, "after-start"), "failed");
  for (const step of [0, 5 * MIN, 15 * MIN]) watchdog(calm, (now += step));
  calm.set(A, "active");
  watchdog(calm, (now += MIN));
  watchdog(calm, now + 29 * MIN);
  calm.set(A, "failed");
  calm.clear();
  watchdog(calm, (now += 30 * MIN));
  expect(calm.calls()).toEqual([]); // active for under 60 minutes: still the 60-minute wait
  calm.set(A, "active");
  watchdog(calm, (now += MIN));
  watchdog(calm, (now += 60 * MIN));
  calm.set(A, "failed");
  watchdog(calm, (now += 1));
  expect(calm.calls()).toEqual([`reset-failed ${A}`, `start ${A}`]);
  calm.clear();
  watchdog(calm, now + 5 * MIN - 1);
  expect(calm.calls()).toEqual([]);
  watchdog(calm, now + 5 * MIN);
  expect(calm.calls()).toEqual([`reset-failed ${A}`, `start ${A}`]);
});

// curl stub: a probe answers from a file; a heartbeat (read from --config) is recorded.
function health(sys: ReturnType<typeof systemd>, probe: string, now = 5_000_000, state = true) {
  writeFileSync(join(sys.dir, "curl"), `#!/bin/bash
for a in "$@"; do [[ $a == --config ]] && { cat > /dev/null; echo beat >> "${sys.dir}/beats"; printf 204; exit 0; }; done
IFS=/ read -r rc a b < "${sys.dir}/probe"; printf '%s/%s' "$a" "$b"; exit "$rc"
`, { mode: 0o755 });
  writeFileSync(join(sys.dir, "probe"), probe);
  writeFileSync(join(sys.dir, "social-tunnel-heartbeat.url"), "https://incidents.betterstack.com/api/v1/heartbeat/abc123");
  if (!existsSync(join(sys.dir, "beats"))) writeFileSync(join(sys.dir, "beats"), "");
  const out = Bun.spawnSync(["bash", join(LINUX, "st-domains-health")], { env: { PATH: `${sys.dir}:/usr/bin:/bin`,
    ST_PROBE_HOST: "www.instagram.com", ST_PROXY_PORT: "8888", ST_POLICY_FILE: join(sys.dir, "none"), CREDENTIALS_DIRECTORY: sys.dir,
    ST_HEALTH_NOW: String(now), ...(state ? { STATE_DIRECTORY: sys.dir } : {}) } });
  return { code: out.exitCode, err: out.stderr.toString(), beats: readFileSync(join(sys.dir, "beats"), "utf8").trim().split("\n").filter(Boolean).length };
}

test("[RT7] health exits non-zero with supervisor_failed and sends no heartbeat while the supervisor is failed", () => {
  const sys = systemd({ [A]: "failed" });
  const down = health(sys, "0/200/200");
  expect(down.code).toBe(1);
  expect(down.err).toContain("supervisor_failed");
  expect(down.beats).toBe(0);
});

test("[RT8] health treats an unreadable or other unit state as supervisor_state_unknown and sends no heartbeat", () => {
  for (const state of ["activating", "inactive", "deactivating"]) {
    const sys = systemd({ [A]: state });
    const out = health(sys, "0/200/200");
    expect([state, out.code, out.beats]).toEqual([state, 1, 0]);
    expect(out.err).toContain("supervisor_state_unknown");
  }
  const broken = systemd({ [A]: "active" });
  writeFileSync(join(broken.dir, "broken"), "");
  const out = health(broken, "0/200/200");
  expect([out.code, out.beats]).toEqual([1, 0]);
  expect(out.err).toContain("supervisor_state_unknown");

  const fine = health(systemd({ [A]: "active" }), "0/200/200");
  expect([fine.code, fine.beats, fine.err]).toEqual([0, 1, ""]);
});

test("[RT9] health writes unchanged failure lines once, then at most once per hour", () => {
  const sys = systemd({ [A]: "active" });
  const MIN = 60;
  let now = 5_000_000;
  const first = health(sys, "56/403/000", now);
  expect(first.code).toBe(1);
  expect(first.err).toContain("proxy_rejected_connect");
  expect(health(sys, "56/403/000", now + MIN)).toMatchObject({ code: 1, err: "" });
  expect(health(sys, "56/403/000", now + 59 * MIN)).toMatchObject({ code: 1, err: "" });
  expect(health(sys, "56/403/000", (now += 60 * MIN)).err).toContain("proxy_rejected_connect");
  expect(health(sys, "56/403/000", now + MIN)).toMatchObject({ code: 1, err: "" });
  // A different failure is written at once.
  sys.set(A, "failed");
  const changed = health(sys, "56/403/000", now + 2 * MIN);
  expect(changed.err).toContain("supervisor_failed");
  expect(changed.err).toContain("proxy_rejected_connect");
  // Recovery forgets the last failure, so the next one is written again.
  sys.set(A, "active");
  expect(health(sys, "0/200/200", now + 3 * MIN)).toMatchObject({ code: 0, err: "" });
  sys.set(A, "failed");
  expect(health(sys, "56/403/000", now + 4 * MIN).err).toContain("supervisor_failed");
  // With no state directory every failing run writes its lines, as before.
  const bare = systemd({ [A]: "active" });
  expect(health(bare, "56/403/000", now, false).err).toContain("proxy_rejected_connect");
  expect(health(bare, "56/403/000", now + MIN, false).err).toContain("proxy_rejected_connect");
});
