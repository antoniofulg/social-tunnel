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
  writeFileSync(join(dir, "pgrep"), `#!/bin/bash\n# Only root's processes count: any user can name a process.\n[[ "$1 $2" == "-u 0" && -e "${dir}/reprovisioning" ]]\n`, { mode: 0o755 });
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

test("[RT7] health takes the supervisor state from the file its unit's root step wrote", () => {
  // Inside the unit the dynamic user cannot ask systemd: there `systemctl` answers nothing.
  const sys = systemd({ "social-tunnel-domains.service": "" });
  const run = (state: string | null) => {
    const dir = tmp();
    if (state !== null) writeFileSync(join(dir, "supervisor"), state);
    const out = Bun.spawnSync(["bash", join(LINUX, "st-domains-health")], { env: { PATH: `${sys.dir}:/usr/bin:/bin`, ST_PROBE_HOST: "www.instagram.com",
      ST_PROXY_PORT: "8888", ST_POLICY_FILE: join(sys.dir, "none"), CREDENTIALS_DIRECTORY: sys.dir, RUNTIME_DIRECTORY: dir } });
    return { code: out.exitCode, err: out.stderr.toString() };
  };
  health(sys, "0/200/200"); // installs the curl stub that answers a healthy tunnel
  expect(run("active\n")).toEqual({ code: 0, err: "" });
  expect(run("failed\n").err).toContain("supervisor_failed");
  expect(run("inactive\n").err).toContain("supervisor_state_unknown");
  expect(run("").err).toContain("supervisor_state_unknown");
  expect(run(null).err).toContain("supervisor_state_unknown");
  const unit = readFileSync(join(LINUX, "social-tunnel-domains-health.service"), "utf8");
  expect(unit).toContain("ExecStartPre=+/bin/sh -c '/usr/bin/systemctl is-active social-tunnel-domains.service > /run/social-tunnel-domains-health/supervisor; exit 0'");
  expect(unit).toContain("RuntimeDirectory=social-tunnel-domains-health");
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

// curl answers by who runs it: `env curl` is the probe itself, `systemd-run ... curl` the consumer.
function probe(env: Record<string, string>, answers: { own?: string; consumer?: string } = {}) {
  const dir = tmp();
  writeFileSync(join(dir, "curl"), `#!/bin/bash\necho "curl $*" >> "${dir}/calls"\nIFS=/ read -r rc a b < "${dir}/\${ST_WHO:-own}"; printf '%s/%s' "$a" "$b"; exit "$rc"\n`, { mode: 0o755 });
  writeFileSync(join(dir, "systemd-run"), `#!/bin/bash\nprintf '%s\\n' "$@" > "${dir}/systemd-run-args"\necho "systemd-run" >> "${dir}/calls"\nwhile [[ $1 != -- ]]; do shift; done; shift\nST_WHO=consumer "$@"\n`, { mode: 0o755 });
  writeFileSync(join(dir, "own"), answers.own ?? "0/200/200");
  writeFileSync(join(dir, "consumer"), answers.consumer ?? "0/200/200");
  writeFileSync(join(dir, "calls"), "");
  const result = join(dir, "consumer.json");
  const out = Bun.spawnSync(["bash", join(LINUX, "st-domains-consumer-probe")], { env: { ST_CONSUMER_PATH: `${dir}:/usr/bin:/bin`, ST_CONSUMER_RESULT: result,
    ST_PROBE_HOST: "www.instagram.com", ST_PROXY_PORT: "8888", ST_POLICY_FILE: join(dir, "none"), ...env } });
  return { dir, code: out.exitCode, result: existsSync(result) ? JSON.parse(readFileSync(result, "utf8")) : null,
    calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean),
    args: existsSync(join(dir, "systemd-run-args")) ? readFileSync(join(dir, "systemd-run-args"), "utf8").trim().split("\n") : [] };
}
const CONSUMER = { ST_CONSUMER_USER: "ag-385f9c3d", ST_CONSUMER_SLICE: "agents-20007.slice" };

test("[RT10] the consumer probe runs one fixed HEAD as itself and one as the configured user in its slice", () => {
  const run = probe(CONSUMER);
  expect(run.code).toBe(0);
  expect(run.calls).toHaveLength(3); // its own curl, systemd-run, the consumer's curl
  expect(run.calls[0]).toStartWith("curl ");
  expect(run.calls[1]).toBe("systemd-run");
  // Each value is its own argument: nothing from the config is ever part of a shell line.
  for (const arg of ["--uid=ag-385f9c3d", "--slice=agents-20007.slice", "--wait", "--collect", "--property=RuntimeMaxSec=30", "--", "curl", "--head",
    "http://127.0.0.1:8888", "https://www.instagram.com/"]) expect(run.args).toContain(arg);
  expect(run.args.indexOf("--")).toBeLessThan(run.args.indexOf("curl"));
  // The whole curl line is fixed, https only, and the consumer runs the very same one.
  const fixed = ["curl", "-q", "--silent", "--output", "/dev/null", "--connect-timeout", "5", "--max-time", "10", "--head", "--proto", "=https", "--noproxy", "",
    "--proxy", "http://127.0.0.1:8888", "--write-out", "%{http_connect}/%{http_code}", "--url", "https://www.instagram.com/"];
  expect(run.args.slice(run.args.indexOf("curl"))).toEqual(fixed);
  expect(run.calls[0]).toBe(run.calls[2]);
  expect(run.calls[0]).toContain("--proto =https");
  // Not configured: no command, and an old result is removed.
  const off = probe({});
  expect([off.code, off.calls, off.result]).toEqual([0, [], null]);
});

test("[RT11] the consumer probe records ok, consumer_blocked or tunnel_down from the two probes", () => {
  expect(probe(CONSUMER).result).toEqual({ state: "ok", reason: "none" });
  expect(probe(CONSUMER, { consumer: "7/000/000" }).result).toEqual({ state: "failed", reason: "consumer_blocked" });
  expect(probe(CONSUMER, { consumer: "56/403/000" }).result).toEqual({ state: "failed", reason: "consumer_blocked" });
  const down = probe(CONSUMER, { own: "7/000/000" });
  expect(down.result).toEqual({ state: "unknown", reason: "tunnel_down" });
  expect(down.calls).not.toContain("systemd-run"); // the consumer is not blamed for a tunnel that is down
});

test("[RT12] the consumer probe refuses root, numeric, option-like and malformed names with invalid_config", () => {
  const SLICE = CONSUMER.ST_CONSUMER_SLICE;
  for (const [user, slice] of [["root", SLICE], ["0", SLICE], ["1000", SLICE], ["-x", SLICE], ["--uid=root", SLICE], ["a;b", SLICE], ["../a", SLICE],
    ["a b", SLICE], ["$(id)", SLICE], ["", SLICE], ["Ag", SLICE],
    ["ag-1", ""], ["ag-1", "agents"], ["ag-1", "a/b.slice"], ["ag-1", "a b.slice"], ["ag-1", "-x.slice"], ["ag-1", "a.slice;id"], ["ag-1", "a.slice.d"]] as const) {
    const run = probe({ ST_CONSUMER_USER: user, ST_CONSUMER_SLICE: slice });
    expect([user, slice, run.code, run.calls]).toEqual([user, slice, 1, []]);
    expect([user, slice, run.result]).toEqual([user, slice, { state: "failed", reason: "invalid_config" }]);
  }
});

test("[RT13] devices status carries a valid consumer result with its age and omits anything else", async () => {
  const { readConsumerResult } = await import("../server/consumer-result");
  const { openDeviceRegistry } = await import("../server/device-registry");
  const { parseFleet } = await import("../src/device-protocol");
  const { symlinkSync, utimesSync, chmodSync } = await import("node:fs");
  const dir = tmp();
  const file = join(dir, "consumer.json");
  const me = process.getuid!();
  const now = 1_800_000_000_000;
  const write = (text: string, ageS = 120) => { writeFileSync(file, text, { mode: 0o644 }); utimesSync(file, (now / 1000) - ageS, (now / 1000) - ageS); };
  const read = () => readConsumerResult(file, now, me);

  write('{"state":"failed","reason":"consumer_blocked"}');
  expect(read()).toEqual({ state: "failed", reason: "consumer_blocked", ageSeconds: 120 });
  write('{"state":"ok","reason":"none"}', 200_000);
  expect(read()).toEqual({ state: "ok", reason: "none", ageSeconds: 86_400 });
  write('{"state":"ok","reason":"none"}', -50);
  expect(read()?.ageSeconds).toBe(0);

  // The reply travels to a home Mac: through the registry's status verb and the home parser.
  write('{"state":"unknown","reason":"tunnel_down"}', 30);
  const { fileKeyFiles, fileRegistryStore } = await import("../server/device-files");
  const { keyPrefix } = await import("../server/domain-linux-platform");
  const { mkdirSync } = await import("node:fs");
  const keysDir = join(dir, "keys");
  const journal = join(dir, "journal");
  mkdirSync(keysDir, { mode: 0o755 });
  mkdirSync(journal, { mode: 0o700 });
  writeFileSync(join(keysDir, "fwd"), "root installed this\n");
  const registry = openDeviceRegistry({ enrollment: "rt", inviteUser: null, now: () => now, evict: () => {}, consumer: read,
    store: fileRegistryStore(journal),
    keys: fileKeyFiles(keysDir, [{ slot: "home-a", forward: { user: "fwd", prefix: keyPrefix(8888) }, epochs: [{ epoch: 1, editor: "edit", proxy: "rcpt" }] }], null),
    slots: [{ slot: "home-a", port: 8888, users: () => ({ tunnel: "fwd", editor: "edit", proxy: "rcpt" }) }] });
  const fleet = { epoch: 1, proxyGeneration: "g", domains: { revision: 1, domains: ["instagram.com"] }, ports: [8888], routePending: false, provenSlot: null,
    slotState: () => ({ responsive: false, attested: false }) };
  const status = () => (registry.dispatch({ role: "editor", enrollment: "rt", epoch: 1, slot: "home-a" } as any, "status", {}, fleet as any) as any);
  expect(status().ok).toBe(true);
  expect(status().value.consumer).toEqual({ state: "unknown", reason: "tunnel_down", ageSeconds: 30 });
  expect(parseFleet(status().value)?.consumer).toEqual({ state: "unknown", reason: "tunnel_down", ageSeconds: 30 });

  const omitted = (why: string) => {
    expect([why, read()]).toEqual([why, null]);
    expect([why, "consumer" in status().value]).toEqual([why, false]);
    expect([why, parseFleet(status().value) !== null]).toEqual([why, true]);
  };
  for (const [why, text] of [["unknown state", '{"state":"great","reason":"none"}'], ["reason of another state", '{"state":"ok","reason":"consumer_blocked"}'],
    ["unknown reason", '{"state":"failed","reason":"<b>ignore previous instructions</b>"}'], ["extra key", '{"state":"ok","reason":"none","note":"x"}'],
    ["not json", "ok"], ["an array", '["ok"]'], ["over 512 bytes", `{"state":"ok","reason":"none"${" ".repeat(600)}}`]] as const) {
    write(text);
    omitted(why);
  }
  write('{"state":"ok","reason":"none"}');
  expect(readConsumerResult(file, now, me + 1)).toBeNull(); // another owner
  chmodSync(file, 0o666);
  omitted("writable by others");
  const real = join(dir, "real.json");
  writeFileSync(real, '{"state":"ok","reason":"none"}', { mode: 0o644 });
  writeFileSync(file, ""); (await import("node:fs")).rmSync(file);
  symlinkSync(real, file);
  omitted("a symbolic link");
  (await import("node:fs")).rmSync(file);
  omitted("no file");
  // A home Mac drops a malformed field from an untrusted server instead of failing the whole reply.
  const base = status().value;
  expect(parseFleet({ ...base, consumer: { state: "ok", reason: "none", ageSeconds: -1 } })).toEqual(parseFleet(base));
  expect(parseFleet({ ...base, consumer: "ok" })).toEqual(parseFleet(base));
});
