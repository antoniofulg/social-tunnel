import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { Server, utils, type Connection } from "ssh2";
import { fileKeyFiles, fileRegistryStore } from "../server/device-files";
import { openDeviceRegistry, type RegistryState } from "../server/device-registry";
import type { FleetStatus } from "../server/domain-authority";
import { checkBindAttachments, manifestConflicts, keyPrefix, parseManifest, restrictedKeys } from "../server/domain-linux-platform";
import { createForwardEviction, EVICT_AFTER_MS, EVICT_STALE_AFTER_MS, HOLD_OUT_MS, roleBindings } from "../server/domain-linux-supervisor";
import { createForwardFleet } from "../server/forward-attestation";
import { loadConfig } from "../src/config";
import { parseTtl } from "../src/device-cli";
import { decodeInviteCode, deviceName, encodeInviteCode, generateDeviceKey, inviteCredential, newInviteSecret, parseFleet, publicKeyBody, type ConsumerView } from "../src/device-protocol";
import { captureDomainSelection } from "../src/domain-enrollment";
import { hashBytes, renderDomainPolicy } from "../src/domain-policy";
import { DOMAIN_COMMANDS, DOMAIN_VERBS, isDeviceVerb, ROLE_VERBS, type DomainVerb } from "../src/domain-protocol";
import { createManagedRun } from "../src/domain-runtime";
import { domainRoleClient } from "../src/domain-wire";
import { parseManagedDomainSnapshot } from "../src/managed-domains";
import { leaveServer } from "../src/leave";
import { modePath, readMode, writeMode } from "../src/mode";
import { readState } from "../src/state";
import { main } from "../src/cli";
import { cli, keyPair, localDial, testIo, tmp, until, writeConfig } from "./helpers";
import { pair } from "./proxy-harness";
import { freePort, setup } from "./ssh-server";

const ENROLL = "fleet-test";
const DOMAINS = ["instagram.com", "threads.net"];
const pub = () => generateDeviceKey().body;
const trio = () => ({ tunnel: pub(), editor: pub(), proxy: pub() });

function registryFixture(options: { claimed?: string[]; inviteUser?: string | null; ports?: [number, number] } = {}) {
  const dir = tmp();
  const keysDir = join(dir, "keys");
  const journal = join(dir, "journal");
  mkdirSync(keysDir, { mode: 0o755 });
  mkdirSync(journal, { mode: 0o700 });
  const [a, b] = options.ports ?? [8888, 8889];
  const slots = [{ slot: "home-a", port: a }, { slot: "home-b", port: b }];
  const inviteUser = options.inviteUser === undefined ? "join" : options.inviteUser;
  const users = (slot: string) => ({ tunnel: `${slot}-fwd`, editor: `${slot}-edit`, proxy: `${slot}-rcpt` });
  for (const slot of options.claimed ?? ["home-a"]) writeFileSync(join(keysDir, users(slot).tunnel), "root installed this\n");
  const evicted: string[] = [];
  const clock = { now: 1_800_000_000_000 };
  const live = new Set<string>();
  const consumer: { current: ConsumerView | null } = { current: null };
  const fleet: FleetStatus = { epoch: 1, proxyGeneration: "gen-1", domains: { revision: 4, domains: DOMAINS }, ports: [a, b], routePending: false,
    provenSlot: null, slotState: (slot) => ({ responsive: live.has(slot), attested: live.has(slot) }) };
  const open = () => openDeviceRegistry({
    enrollment: ENROLL, inviteUser, now: () => clock.now, evict: (slot) => void evicted.push(slot), consumer: () => consumer.current,
    store: fileRegistryStore(journal),
    keys: fileKeyFiles(keysDir, slots.map(({ slot, port }) => ({ slot, forward: { user: users(slot).tunnel, prefix: keyPrefix(port) },
      epochs: [{ epoch: 1, editor: users(slot).editor, proxy: users(slot).proxy },
        { epoch: 2, editor: `${slot}-edit2`, proxy: `${slot}-rcpt2` }] })), inviteUser),
    slots: slots.map(({ slot, port }) => ({ slot, port, users: (epoch) => epoch === 1 ? users(slot) : null })),
  });
  const registry = open();
  const editor = (slot: string) => ({ role: "editor", enrollment: ENROLL, epoch: 1, slot } as const);
  const joiner = { role: "joiner", enrollment: ENROLL, epoch: 1 } as const;
  const as = (slot: string, verb: "status" | "heartbeat" | "invite" | "promote" | "revoke", input: unknown = {}) =>
    registry.dispatch(editor(slot), verb, input, fleet) as any;
  const invite = (name = "MacBook", role = "fallback", ttlMs = 900_000) => {
    const secret = newInviteSecret();
    const { publicKey, proofDigest, proof } = inviteCredential(secret);
    const reply = as("home-a", "invite", { name, role, ttlMs, publicKey, proofDigest });
    return { reply, secret, proof, publicKey, inviteId: reply.value?.inviteId as string };
  };
  const join_ = (inviteId: string, proof: string, keys = trio()) => registry.dispatch(joiner, "join", { inviteId, proof, keys }, fleet) as any;
  const devices = () => as("home-a", "status").value.devices as any[];
  const file = (user: string) => existsSync(join(keysDir, user)) ? readFileSync(join(keysDir, user), "utf8") : null;
  return { registry, open, as, invite, join: join_, devices, file, fleet, live, evicted, clock, keysDir, journal, users, consumer };
}

describe("failover PAC", () => {
  const find = (bytes: string) => {
    const source = Buffer.from(JSON.parse(bytes).ProxySettings.ProxyPacUrl.split(",")[1], "base64").toString();
    const fn = runInNewContext(`${source}\nFindProxyForURL`) as (url: string, host: string) => string;
    return (host: string) => fn(`https://${host}/`, host);
  };
  test("[MM1] chosen domains list every home in priority order and never DIRECT", () => {
    const pac = find(renderDomainPolicy(8888, { epoch: 1, revision: 2, routes: ["instagram.com"], ports: [8888, 8889] }));
    expect(pac("instagram.com")).toBe("PROXY 127.0.0.1:8888; PROXY 127.0.0.1:8889");
    expect(pac("www.instagram.com")).toBe("PROXY 127.0.0.1:8888; PROXY 127.0.0.1:8889");
    expect(pac(`${"a".repeat(32)}.e1.r2.pac.invalid`)).not.toContain("DIRECT");
    const promoted = find(renderDomainPolicy(8888, { epoch: 1, revision: 3, routes: ["instagram.com"], ports: [8889, 8888] }));
    expect(promoted("instagram.com")).toBe("PROXY 127.0.0.1:8889; PROXY 127.0.0.1:8888");
  });
  test("[MM2] a single-home policy keeps its exact bytes, and unusable port lists are refused", () => {
    const base = { epoch: 1, revision: 2, routes: ["instagram.com"] };
    expect(renderDomainPolicy(8888, { ...base, ports: [8888] })).toBe(renderDomainPolicy(8888, base));
    for (const ports of [[], [8888, 8888], [0], [65536], [1.5], [1, 2, 3, 4, 5]]) {
      expect(() => renderDomainPolicy(8888, { ...base, ports })).toThrow("invalid enrolled port");
    }
  });
});

describe("device registry", () => {
  test("[MM3] a first start adopts root-installed Macs and an invite adds one behind them", () => {
    const f = registryFixture();
    expect(f.devices().map((d) => [d.name, d.slot, d.priority, d.role, d.self])).toEqual([["Mac 1", "home-a", 1, "primary", true]]);
    const { reply, inviteId, proof, publicKey } = f.invite();
    expect(reply.value).toMatchObject({ user: "join", slot: "home-b", port: 8889 });
    expect(f.file("join")).toBe(`restrict ssh-ed25519 ${publicKey}\n`);
    const keys = trio();
    const joined = f.join(inviteId, proof, keys);
    expect(joined.value).toMatchObject({ port: 8889, users: f.users("home-b"), epoch: 1, baseline: { revision: 4, domains: DOMAINS } });
    expect(f.file("home-b-fwd")).toBe(`restrict,port-forwarding,permitlisten="127.0.0.1:8889" ssh-ed25519 ${keys.tunnel}\n`);
    expect(f.file("home-b-edit")).toBe(`restrict ssh-ed25519 ${keys.editor}\n`);
    expect(f.file("home-b-rcpt")).toBe(`restrict ssh-ed25519 ${keys.proxy}\n`);
    expect(statSync(join(f.keysDir, "home-b-fwd")).mode & 0o777).toBe(0o644);
    expect(f.registry.desiredPorts()).toEqual([8888, 8889]);
    expect(f.file("home-a-fwd")).toBe("root installed this\n");
  });
  test("[MM4] a primary invite goes first, and promote reorders without touching keys", () => {
    const f = registryFixture();
    const { inviteId, proof } = f.invite("Studio", "primary");
    f.join(inviteId, proof);
    expect(f.registry.desiredPorts()).toEqual([8889, 8888]);
    const before = readdirSync(f.keysDir).map((n) => readFileSync(join(f.keysDir, n), "utf8"));
    const id = f.devices().find((d) => d.slot === "home-a").id;
    const result = f.as("home-b", "promote", { deviceId: id });
    expect(result.value.route).toEqual({ state: "applied", ports: [8888, 8889] });
    expect(f.registry.desiredPorts()).toEqual([8888, 8889]);
    expect(readdirSync(f.keysDir).map((n) => readFileSync(join(f.keysDir, n), "utf8"))).toEqual(before);
    expect(f.as("home-a", "promote", { deviceId: "d-0000000000000000" }).code).toBe("unknown_device");
  });
  test("[SEC-001] an invite is single use, expires, and answers every bad attempt the same way", () => {
    const f = registryFixture();
    const one = f.invite();
    const keys = trio();
    expect(f.join(one.inviteId, "0".repeat(64)).code).toBe("invite_invalid");
    expect(f.join("i-0000000000000000", one.proof).code).toBe("invite_invalid");
    expect(f.join(one.inviteId, one.proof, keys).ok).toBe(true);
    // The same Mac may repeat a join whose reply was lost; another one may not.
    expect(f.join(one.inviteId, one.proof, keys).ok).toBe(true);
    expect(f.join(one.inviteId, one.proof).code).toBe("invite_invalid");
    expect(f.devices()).toHaveLength(2);
    f.clock.now += 900_001;
    expect(f.join(one.inviteId, one.proof, keys).code).toBe("invite_invalid");
    expect(f.file("join")).toBeNull();
    const late = registryFixture();
    const two = late.invite();
    late.clock.now += 900_000;
    expect(late.join(two.inviteId, two.proof).code).toBe("invite_invalid");
    expect(late.file("home-b-fwd")).toBeNull();
  });
  test("[SEC-002] the server stores no invite secret and no private key", () => {
    const f = registryFixture();
    const { secret, proof } = f.invite();
    const stored = [f.journal, f.keysDir].flatMap((d) => readdirSync(d).map((n) => readFileSync(join(d, n), "utf8"))).join("\n");
    for (const text of [proof, secret.toString("hex"), secret.toString("base64"), secret.toString("base64url"), "PRIVATE KEY"]) {
      expect(stored).not.toContain(text);
    }
    expect(statSync(join(f.journal, "devices.json")).mode & 0o777).toBe(0o600);
  });
  test("[SEC-003] key text that could add an option, a line or a second key is refused", () => {
    const f = registryFixture();
    const { inviteId, proof } = f.invite();
    const good = pub();
    for (const bad of [`${good}\nssh-ed25519 ${pub()}`, `${good} x`, `command="sh" ${good}`, good.slice(0, 67), "A".repeat(68), 7, null]) {
      expect(f.join(inviteId, proof, { ...trio(), tunnel: bad as string }).code).toBe("invalid_request");
    }
    expect(f.join(inviteId, proof, { tunnel: good, editor: good, proxy: pub() }).code).toBe("invalid_request");
    expect(f.file("home-b-fwd")).toBeNull();
    const second = registryFixture();
    const i = second.invite();
    expect(second.join(i.inviteId, i.proof, { ...trio(), editor: i.publicKey }).code).toBe("invite_invalid");
  });
  test("[SEC-004] revoke removes keys before ending sessions, frees the slot and cuts off the device's requests", () => {
    const f = registryFixture();
    const { inviteId, proof } = f.invite();
    f.join(inviteId, proof);
    const id = f.devices().find((d) => d.slot === "home-b").id;
    f.evicted.length = 0;
    expect(f.as("home-b", "revoke", { deviceId: id }).code).toBe("conflict");
    expect(f.as("home-a", "revoke", { deviceId: id }).ok).toBe(true);
    for (const user of Object.values(f.users("home-b"))) expect(f.file(user)).toBeNull();
    expect(f.evicted).toContain("home-b");
    expect(f.registry.unclaimed()).toEqual(["home-b"]);
    expect(f.as("home-b", "status").code).toBe("unauthorized");
    expect(f.registry.enrolled("home-b")).toBe(false);
    // The used invite dies with the device it made.
    expect(f.join(inviteId, proof).code).toBe("invite_invalid");
    expect(f.registry.revoke(f.devices()[0].id)).toEqual({ ok: false, code: "last_device" });
    expect(f.file("home-a-fwd")).not.toBeNull();
  });
  test("[SEC-005] a joiner can only join, and an editor cannot join", () => {
    const f = registryFixture();
    const joiner = { role: "joiner", enrollment: ENROLL, epoch: 1 } as const;
    for (const verb of DOMAIN_VERBS.filter(isDeviceVerb).filter((v) => v !== "join")) {
      expect(f.registry.dispatch(joiner, verb, {}, f.fleet)).toEqual({ ok: false, code: "unauthorized" });
    }
    expect(f.registry.dispatch({ role: "editor", enrollment: ENROLL, epoch: 1, slot: "home-a" }, "join", {}, f.fleet)).toEqual({ ok: false, code: "unauthorized" });
    expect([...ROLE_VERBS.joiner]).toEqual(["join"]);
    expect([...ROLE_VERBS.proxy].some(isDeviceVerb)).toBe(false);
    expect(DOMAIN_VERBS.slice(0, 7)).toEqual(["inspect", "add", "remove", "begin", "receipt", "attest", "reconcile"]);
  });
  test("[SEC-014] revoking a Mac ends the invites it made, and any invite can be cancelled", () => {
    const f = registryFixture();
    const mine = f.invite();
    f.join(mine.inviteId, mine.proof);
    const second = f.devices().find((d) => d.slot === "home-b").id;
    const thief = registryFixture();
    const own = thief.devices()[0].id;
    const planted = thief.invite();
    expect(thief.registry.revoke(own)).toEqual({ ok: false, code: "last_device" });
    const state = JSON.parse(readFileSync(join(f.journal, "devices.json"), "utf8"));
    // Give the second Mac an unused invite of its own, as if a third slot were free.
    state.invites.push({ ...state.invites[0], id: "i-00000000000000aa", publicKey: pub(), by: second, usedBy: null, proofDigest: "a".repeat(64) });
    writeFileSync(join(f.journal, "devices.json"), JSON.stringify(state));
    const again = f.open();
    expect(again.revoke(second).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(f.journal, "devices.json"), "utf8")).invites).toEqual([]);
    expect(f.file("join")).toBeNull();
    expect(thief.registry.revoke(planted.inviteId).ok).toBe(true);
    expect(thief.join(planted.inviteId, planted.proof).code).toBe("invite_invalid");
    expect(thief.file("join")).toBeNull();
  });
  test("[SEC-015] a key any account already uses is refused, for invites and joins", () => {
    const f = registryFixture();
    const rooted = trio();
    writeFileSync(join(f.keysDir, "home-a-fwd"), `${keyPrefix(8888)}ssh-ed25519 ${rooted.tunnel}\n`);
    writeFileSync(join(f.keysDir, "home-a-edit"), `restrict ssh-ed25519 ${rooted.editor}\n`);
    const i = f.invite();
    expect(f.join(i.inviteId, i.proof, { ...trio(), proxy: rooted.editor }).code).toBe("invite_invalid");
    expect(f.join(i.inviteId, i.proof, { ...trio(), tunnel: rooted.tunnel }).code).toBe("invite_invalid");
    const g = registryFixture();
    writeFileSync(join(g.keysDir, "home-a-edit"), `restrict ssh-ed25519 ${rooted.editor}\n`);
    expect(g.as("home-a", "invite", { name: "x", role: "fallback", ttlMs: 900_000, publicKey: rooted.editor, proofDigest: "b".repeat(64) }).code).toBe("conflict");
  });
  test("[MM41] every slot's port stays in the route, and no invite is made for a port Chrome does not list", () => {
    const f = registryFixture();
    expect(f.registry.desiredPorts()).toEqual([8888, 8889]);
    f.fleet.ports = [8888];
    expect(f.invite().reply.code).toBe("conflict");
    f.fleet.ports = [8888, 8889];
    const i = f.invite();
    expect(f.join(i.inviteId, i.proof).ok).toBe(true);
    expect(f.as("home-b", "revoke", { deviceId: f.devices().find((d) => d.slot === "home-a").id }).ok).toBe(true);
    expect(f.registry.desiredPorts()).toEqual([8889, 8888]);
  });
  test("[SEC-016] a revoke cut short by a crash is finished at the next start, and a claim clears every old key", () => {
    const f = registryFixture();
    const i = f.invite();
    f.join(i.inviteId, i.proof);
    const id = f.devices().find((d) => d.slot === "home-b").id;
    expect(f.as("home-a", "revoke", { deviceId: id }).ok).toBe(true);
    // A join writes only the current epoch's keys, so a later epoch's key would outlive its Mac.
    const leftover = () => writeFileSync(join(f.keysDir, "home-b-edit2"), `restrict ssh-ed25519 ${pub()}\n`);
    leftover();
    f.open();
    expect(f.file("home-b-edit2")).toBeNull();
    leftover();
    const next = f.invite();
    f.evicted.length = 0;
    expect(f.join(next.inviteId, next.proof).ok).toBe(true);
    expect(f.file("home-b-edit2")).toBeNull();
    expect(f.evicted).toContain("home-b");
  });
  test("[MM5] no slot, no invite account, too many invites and bad input are named", () => {
    const f = registryFixture({ claimed: ["home-a", "home-b"] });
    expect(f.invite().reply.code).toBe("no_free_slot");
    expect(registryFixture({ inviteUser: null }).invite().reply.code).toBe("unsupported");
    const g = registryFixture();
    expect(g.invite("bad\nname").reply.code).toBe("invalid_request");
    expect(g.invite("ok", "owner").reply.code).toBe("invalid_request");
    expect(g.invite("ok", "fallback", 1).reply.code).toBe("invalid_request");
    expect(g.invite().reply.ok).toBe(true);
    expect(g.invite().reply.code).toBe("no_free_slot");
    g.clock.now += 900_001;
    expect(g.invite().reply.ok).toBe(true);
  });
  test("[MM6] states come from live forwards, browser proof, then heartbeats", () => {
    const f = registryFixture();
    const { inviteId, proof } = f.invite();
    f.join(inviteId, proof);
    const states = () => f.devices().map((d) => d.state);
    expect(states()).toEqual(["offline", "offline"]);
    f.as("home-b", "heartbeat", { mode: "monitor" });
    expect(states()).toEqual(["offline", "monitor"]);
    f.clock.now += 50_000;
    expect(states()).toEqual(["offline", "offline"]);
    f.live.add("home-a").add("home-b");
    f.fleet.ports = [8888, 8889];
    expect(states()).toEqual(["active", "standby"]);
    f.fleet.provenSlot = "home-b";
    expect(states()).toEqual(["standby", "active"]);
    f.registry.proved("home-b");
    const view = f.as("home-a", "status").value;
    expect(view).toMatchObject({ activeProven: true, route: { state: "applied", ports: [8888, 8889] } });
    expect(view.devices[1].lastProof).toBe(new Date(f.clock.now).toISOString());
    expect(parseFleet(view)).toEqual(view);
    f.live.clear();
    expect(f.as("home-a", "status").value.activeDevice).toBeNull();
  });
  test("[MM7] the registry survives a restart, repairs key files from itself and refuses a damaged file", () => {
    const f = registryFixture();
    const { inviteId, proof } = f.invite();
    const keys = trio();
    f.join(inviteId, proof, keys);
    writeFileSync(join(f.keysDir, "home-b-edit"), "tampered\n");
    const again = f.open();
    expect(again.desiredPorts()).toEqual([8888, 8889]);
    expect(f.file("home-b-edit")).toBe(`restrict ssh-ed25519 ${keys.editor}\n`);
    const path = join(f.journal, "devices.json");
    const saved = JSON.parse(readFileSync(path, "utf8")) as RegistryState;
    for (const broken of [{ ...saved, enrollment: "other" }, { ...saved, extra: 1 }, { ...saved, devices: [saved.devices[0], saved.devices[0]] },
      { ...saved, devices: [{ ...saved.devices[0], slot: "nowhere" }] }]) {
      writeFileSync(path, JSON.stringify(broken));
      expect(() => f.open()).toThrow("invalid device registry");
    }
    writeFileSync(path, JSON.stringify(saved));
    chmodSync(path, 0o644);
    expect(() => f.open()).toThrow("unsafe device file");
  });
});

describe("linux package", () => {
  const who = (user: string, uid: number) => ({ user, uid, gid: uid });
  const v1 = () => ({ version: 1, enrollment: "e", proxyPort: 8888, sshPort: 2222, chromeSha256: "a".repeat(64), sshdSha256: "b".repeat(64),
    profile: who("chrome", 2001), witness: who("witness", 2002), forward: who("fwd-a", 2003), probe: who("probe", 2004),
    epochs: [{ epoch: 1, generation: "g1", editor: who("edit-a", 2005), receipt: who("rcpt-a", 2006) }],
    baseline: { revision: 0, domains: ["instagram.com"] } });
  const v2 = () => {
    const { proxyPort, forward, epochs, ...rest } = v1();
    return { ...rest, version: 2, join: who("join", 2010),
      slots: [{ slot: "primary", port: proxyPort, forward }, { slot: "second", port: 8889, forward: who("fwd-b", 2011) }],
      epochs: epochs.map(({ editor, receipt, ...e }) => ({ ...e, roles: [{ editor, receipt }, { editor: who("edit-b", 2012), receipt: who("rcpt-b", 2013) }] })) };
  };
  const parse = (o: unknown) => parseManifest(JSON.stringify(o));
  test("[MM8] one-Mac manifests keep their installed binding; multi-slot manifests need separate ports and accounts", () => {
    const m = parse(v1());
    const { forward, profile, witness, probe, epochs, proxyPort, enrollment, sshPort, chromeSha256, sshdSha256 } = v1();
    const accounts = [profile, witness, forward, probe, epochs[0]!.editor, epochs[0]!.receipt];
    // The serialization shipped before failover: an installed server's lifecycle marker depends on it.
    expect(m.binding).toBe(hashBytes(JSON.stringify({ enrollment, proxyPort, sshPort, chromeSha256, sshdSha256, profile, witness, forward, probe, epochs, accounts,
      baseline: { epoch: 1, proxyGeneration: "g1", revision: 0, domains: ["instagram.com"] } })));
    expect(m.slots.map((s) => s.port)).toEqual([8888]);
    const two = parse(v2());
    expect(two.slots.map((s) => s.port)).toEqual([8888, 8889]);
    const broken = (edit: (o: any) => void) => { const o: any = v2(); edit(o); return () => parse(o); };
    expect(broken((o) => o.slots[1].port = 8888)).toThrow("shared home slot");
    expect(broken((o) => o.slots[1].forward = o.slots[0].forward)).toThrow("shared protected account");
    expect(broken((o) => o.join.uid = 2003)).toThrow("shared protected account");
    expect(broken((o) => o.epochs[0].roles.pop())).toThrow("role epoch does not cover every home slot");
    expect(broken((o) => o.slots[1].port = 2222)).toThrow("invalid enrollment manifest");
    expect(broken((o) => o.slots = [])).toThrow("invalid home slots");
    expect(broken((o) => o.extra = 1)).toThrow("invalid enrollment manifest");
  });
  test("[SEC-017] each role account is bound to its own slot and role only", () => {
    const m = parse(v2());
    for (const role of ["editor", "proxy"] as const) {
      const bound = roleBindings(m, m.epochs[0]!, role);
      expect(bound.map((b) => b.identity.slot)).toEqual(["primary", "second"]);
      bound.forEach((b, i) => {
        const account = m.epochs[0]!.roles[i]![role === "editor" ? "editor" : "receipt"];
        expect(b.directory.endsWith(`/${account.user}`)).toBe(true);
        expect<unknown>([b.group, b.identity.role]).toEqual([account.gid, role]);
      });
    }
  });
  test("[SEC-006] adopt-slots may only add: any change to an enrolled identity is refused", () => {
    const before = parse(v1());
    expect(manifestConflicts(before, parse(v2()))).toEqual([]);
    expect(manifestConflicts(before, before)).not.toEqual([]);
    for (const edit of [
      (o: any) => o.slots[0].port = 9999, (o: any) => o.slots[0].forward.uid = 2999, (o: any) => o.enrollment = "x",
      (o: any) => o.epochs[0].generation = "g9", (o: any) => o.epochs[0].roles[0].editor.user = "other", (o: any) => o.baseline.domains = ["evil.com"],
      (o: any) => o.slots.reverse() && o.epochs[0].roles.reverse(), (o: any) => o.chromeSha256 = "c".repeat(64),
    ]) { const o = v2(); edit(o); expect(manifestConflicts(before, parse(o))).not.toEqual([]); }
    const two = parse(v2());
    const moved = v2(); moved.join = who("join2", 2050);
    expect(manifestConflicts(two, parse(moved))).not.toEqual([]);
    expect(manifestConflicts(two, before)).not.toEqual([]);
  });
  test("[SEC-007] every slot needs its own reviewed bind guard and nothing else may be attached", () => {
    const tags = ["1".repeat(16), "2".repeat(16)];
    const row = (id: number, flags: unknown = "multi") => ({ id, attach_type: "cgroup_inet4_bind", attach_flags: flags });
    const program = (map: Record<number, unknown>) => (id: number) => ({ tag: map[id], type: "cgroup_sock_addr" });
    const good = program({ 1: tags[0], 2: tags[1], 3: "3".repeat(16) });
    const check = (rows: any[], p = good, t = tags) => () => checkBindAttachments(rows, "inet4_bind", t, p as any);
    expect(check([row(1), row(2)])).not.toThrow();
    expect(check([row(2), row(1)])).not.toThrow();
    expect(check([row(1)])).toThrow("missing root");
    expect(check([row(1), row(1)])).toThrow("unreviewed");
    expect(check([row(1), row(2), row(3)])).toThrow("missing root");
    expect(check([row(1), row(3)])).toThrow("unreviewed");
    expect(check([row(1), row(2, "override")])).toThrow("missing root");
    expect(check([row(1), row(2, "")])).toThrow("missing root");
    expect(check([row(1), row(2)], ((id: number) => ({ tag: tags[id - 1], type: "cgroup_sock_addr", map_ids: [9] })) as any)).toThrow("mutable");
    expect(check([row(1, "")], good, [tags[0]!])).not.toThrow();
    expect(check([row(1), row(2)], good, [tags[0]!, tags[0]!])).toThrow("expected reviewed");
  });
  test("[SEC-008] a forward key may open only its own slot's port, and only invites may hold several keys", () => {
    const line = `restrict,port-forwarding,permitlisten="127.0.0.1:8889" ssh-ed25519 ${pub()}`;
    expect(restrictedKeys(line, 8889, 1)).toHaveLength(1);
    expect(() => restrictedKeys(line, 8888, 1)).toThrow("invalid restricted public key");
    expect(() => restrictedKeys(line, null, 1)).toThrow("invalid restricted public key");
    expect(() => restrictedKeys(`ssh-ed25519 ${pub()}`, null, 1)).toThrow("invalid restricted public key");
    const two = `restrict ssh-ed25519 ${pub()}\nrestrict ssh-ed25519 ${pub()}`;
    expect(() => restrictedKeys(two, null, 1)).toThrow("invalid restricted public key");
    expect(restrictedKeys(two, null, 4)).toHaveLength(2);
  });
  test("[MM9] a silent forward is ended only after the wait and only when another Mac answers", () => {
    let now = 0;
    const eviction = createForwardEviction(() => now);
    const evict = eviction.judge;
    const a = { slot: "a", held: true, responsive: false, healthy: false };
    const b = { slot: "b", held: true, responsive: true, healthy: true };
    expect(evict([a, b])).toEqual([]);
    now = EVICT_AFTER_MS;
    // After a shared outage the first Mac back does not cost the other its place.
    expect(evict([a, { ...b, responsive: false }])).toEqual([]);
    expect(evict([a, b])).toEqual([]);
    now += EVICT_AFTER_MS;
    expect(evict([a, b])).toEqual(["a"]);
    // A forward that only just connected has not been asked yet.
    const young = createForwardEviction(() => now);
    young.judge([{ ...a, generation: 1 }, b]);
    now += EVICT_STALE_AFTER_MS;
    expect(young.judge([{ ...a, generation: 2 }, b])).toEqual([]);
    now -= EVICT_STALE_AFTER_MS;
    // Only its dead session was judged: a working reconnect is welcome. One that is silent too is held out.
    expect(eviction.heldOut("a")).toBe(false);
    expect(evict([a, b])).toEqual([]);
    now += EVICT_AFTER_MS;
    expect(evict([a, b])).toEqual(["a"]);
    // It reconnects at once and stays held out, so the healthy Mac carries the route.
    now += HOLD_OUT_MS - 1;
    expect([evict([a, b]), eviction.heldOut("a")]).toEqual([[], true]);
    now += 1;
    expect(eviction.heldOut("a")).toBe(false);
    // Answers its port, but not for the current list: given longer, and never ended without a healthy Mac.
    const stale = { ...a, responsive: true };
    expect(evict([stale, b])).toEqual([]);
    now += EVICT_STALE_AFTER_MS / 2;
    expect(evict([{ ...a, held: false }, b])).toEqual([]);
    now += EVICT_STALE_AFTER_MS / 2;
    // A quick reconnect in between did not start the wait over.
    expect(evict([stale, b])).toEqual([]);
    now += EVICT_AFTER_MS;
    expect(evict([stale, b])).toEqual(["a"]);
    now += HOLD_OUT_MS;
    expect(eviction.heldOut("a")).toBe(true);
    // A new Mac in the slot does not inherit the old one's record.
    const fresh = createForwardEviction(() => now);
    fresh.judge([stale, b]);
    now += EVICT_STALE_AFTER_MS;
    expect(fresh.judge([stale, b])).toEqual(["a"]);
    fresh.forget("a");
    expect(fresh.heldOut("a")).toBe(false);
    now -= EVICT_STALE_AFTER_MS;
    // With the healthy Mac gone, a broken one is let back rather than nobody.
    evict([{ ...a, held: false }, { ...b, held: false }]);
    expect(eviction.heldOut("a")).toBe(false);
    // Being healthy clears the record: the next hold-out is short again.
    evict([{ ...stale, healthy: true }, b]);
    evict([a, b]);
    now += EVICT_AFTER_MS;
    expect(evict([a, b])).toEqual(["a"]);
    now += HOLD_OUT_MS;
    expect(eviction.heldOut("a")).toBe(false);
  });
  test("[MM61] after a shared outage a Mac whose dead session was ended may return at once", () => {
    let now = 0;
    const eviction = createForwardEviction(() => now);
    const dead = { slot: "a", held: true, generation: 1, responsive: false, healthy: false };
    const b = { slot: "b", held: true, generation: 1, responsive: true, healthy: true };
    for (; now < 60_000; now += 4200) expect(eviction.judge([dead, { ...b, responsive: false, healthy: false }])).toEqual([]);
    let ended: string[] = [];
    for (const limit = now + 30_000; !ended.length && now < limit; now += 4200) ended = eviction.judge([dead, b]);
    expect([ended, eviction.heldOut("a")]).toEqual([["a"], false]);
    expect(eviction.judge([{ ...dead, generation: 2, responsive: true, healthy: true }, b])).toEqual([]);
    expect(eviction.heldOut("a")).toBe(false);
  });
  test("[MM63] a Mac that is healthy for a moment and then silent again is still held out", () => {
    let now = 0;
    const eviction = createForwardEviction(() => now);
    const a = { slot: "a", held: true, generation: 0, responsive: false, healthy: false };
    const b = { slot: "b", held: true, generation: 1, responsive: true, healthy: true };
    let held = 0;
    for (let cycle = 0; cycle < 10; cycle++) {
      a.generation++;
      eviction.judge([{ ...a, responsive: true, healthy: true }, b]);
      let ended: string[] = [];
      for (let i = 0; i < 10 && !ended.length; i++) { now += 4200; ended = eviction.judge([a, b]); }
      expect(ended).toEqual(["a"]);
      if (eviction.heldOut("a")) { held++; now += HOLD_OUT_MS; }
    }
    expect(held).toBeGreaterThanOrEqual(7);
  });
  test("[MM64] a Mac already held out for an old list gets no free pass when it falls silent", () => {
    let now = 0;
    const eviction = createForwardEviction(() => now);
    const a = { slot: "a", held: true, generation: 1, responsive: true, healthy: false };
    const b = { slot: "b", held: true, generation: 1, responsive: true, healthy: true };
    eviction.judge([a, b]);
    now += EVICT_STALE_AFTER_MS;
    expect(eviction.judge([a, b])).toEqual(["a"]);
    now += HOLD_OUT_MS;
    eviction.judge([{ ...a, responsive: false }, b]);
    now += EVICT_AFTER_MS;
    expect(eviction.judge([{ ...a, responsive: false }, b])).toEqual(["a"]);
    expect(eviction.heldOut("a")).toBe(true);
  });
  test("[MM62] a new session does not inherit the silence of the one before it", () => {
    let now = 0;
    const eviction = createForwardEviction(() => now);
    const a = { slot: "a", held: true, generation: 1, responsive: false, healthy: false };
    const b = { slot: "b", held: true, generation: 1, responsive: true, healthy: true };
    eviction.judge([a, b]);
    now = EVICT_AFTER_MS - 1000;
    expect(eviction.judge([{ ...a, generation: 2 }, b])).toEqual([]);
    now += 10_000;
    expect(eviction.judge([{ ...a, generation: 2 }, b])).toEqual([]);
    now += EVICT_AFTER_MS - 10_000;
    expect(eviction.judge([{ ...a, generation: 2 }, b])).toEqual(["a"]);
  });
  test("[MM50] the health check follows Chrome: next port only on a refused connection, in the policy's order", () => {
    const dir = tmp();
    writeFileSync(join(dir, "curl"), `#!/bin/bash
for a in "$@"; do case "$a" in http://127.0.0.1:*) p=\${a##*:};; esac; done
echo "$p" >> "${dir}/tried"
IFS=/ read -r rc a b <<<"$(cat "${dir}/port-$p")"
printf '%s/%s' "$a" "$b"; exit "$rc"
`, { mode: 0o755 });
    // Health also requires an active supervisor; this test is about the port order.
    writeFileSync(join(dir, "systemctl"), "#!/bin/bash\necho active\n", { mode: 0o755 });
    const policy = join(dir, "policy.json");
    const run = (ports: number[], answers: Record<number, string>) => {
      writeFileSync(join(dir, "tried"), "");
      writeFileSync(policy, renderDomainPolicy(ports[0]!, { epoch: 1, revision: 1, routes: ["instagram.com"], ports } as any));
      for (const [p, text] of Object.entries(answers)) writeFileSync(join(dir, `port-${p}`), text);
      const out = Bun.spawnSync(["bash", join(import.meta.dir, "../server/linux/st-domains-health")], { env: { PATH: `${dir}:/usr/bin:/bin`,
        ST_PROBE_HOST: "www.instagram.com", ST_PROXY_PORT: "8888 8889", ST_POLICY_FILE: policy, CREDENTIALS_DIRECTORY: dir } });
      return [out.exitCode, readFileSync(join(dir, "tried"), "utf8").trim().split("\n").join()];
    };
    expect(run([8888, 8889], { 8888: "7/000/000", 8889: "0/200/200" })).toEqual([0, "8888,8889"]);
    expect(run([8888, 8889], { 8888: "56/502/000", 8889: "0/200/200" })).toEqual([1, "8888"]);
    expect(run([8889, 8888], { 8888: "56/502/000", 8889: "0/200/200" })).toEqual([0, "8889"]);
    expect(run([8888, 8889], { 8888: "7/000/000", 8889: "7/000/000" })).toEqual([1, "8888,8889"]);
  });
  test("[MM10] provisioning builds one guard per slot and attaches all before detaching the old ones", () => {
    const script = readFileSync(join(import.meta.dir, "../server/linux/st-domains-reprovision"), "utf8");
    expect(script.indexOf("bpftool cgroup attach")).toBeLessThan(script.indexOf("bpftool cgroup detach"));
    expect(script).toContain('attest-bind "$LEAF" "${tags[@]}"');
    expect(Bun.spawnSync(["bash", "-n", join(import.meta.dir, "../server/linux/st-domains-reprovision")]).exitCode).toBe(0);
    expect(readFileSync(join(import.meta.dir, "../server/linux/social-tunnel-domains.service"), "utf8")).toContain("/etc/social-tunnel-domains/keys");
  });
});

describe("forward fleet", () => {
  const digest = hashBytes(JSON.stringify(DOMAINS));
  const scope = { epoch: 1, generation: "g" };
  async function home(attest: (host: string) => void) {
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", (data) => {
        attest(/^CONNECT ([^:]+):443/.exec(data.toString())![1]!);
        socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as net.AddressInfo).port, close: () => new Promise((r) => server.close(r)) };
  }
  test("[SEC-009] a Mac proves only its own port, and the proof names the Mac that carried it", async () => {
    let fleet!: ReturnType<typeof createForwardFleet>;
    const claim = (host: string, revision = 4) => ({ enrollment: ENROLL, epoch: 1, generation: "g", revision, domainsDigest: digest, host });
    const as = (slot: string) => ({ enrollment: ENROLL, epoch: 1, generation: "g", slot });
    let impostor = false;
    const a = await home((host) => { fleet.attest(as(impostor ? "b" : "a"), claim(host)); });
    const b = await home((host) => { fleet.attest(as("b"), claim(host, 3)); });
    const owners: Record<string, number | null> = { a: 1, b: 1 };
    fleet = createForwardFleet(ENROLL, [{ slot: "a", port: a.port, ownership: () => owners.a! }, { slot: "b", port: b.port, ownership: () => owners.b! }]);
    try {
      expect(await fleet.refresh(scope)).toBe(true);
      expect(fleet.slotState("a", scope)).toEqual({ responsive: true, attested: true });
      expect(fleet.currentSlot(scope, { revision: 3, domainsDigest: digest })?.slot).toBe("b");
      expect(fleet.freshFor(scope, { revision: 9, domainsDigest: digest })).toBe(0);
      const expected = { generation: "g", revision: 4, domainsDigest: digest };
      const host = `${"a".repeat(32)}.e1.r4.pac.invalid`;
      const watch = fleet.watch(host, scope, expected);
      expect(fleet.attest(as("b"), claim(host, 3))).toBe(false);
      expect(fleet.attest(as("a"), claim(host))).toBe(true);
      expect(await watch.positiveSeen()).toBe(true);
      expect([watch.slot(), watch.valid()]).toEqual(["a", true]);
      owners.a = null;
      expect(watch.valid()).toBe(false);
      watch.close();
      expect(fleet.slotState("a", scope).responsive).toBe(false);
      expect(await fleet.refresh(scope)).toBe(true);
      owners.a = 2;
      impostor = true;
      // b answering a's challenge leaves a responsive but unproven.
      owners.b = null;
      expect(await fleet.refresh(scope)).toBe(false);
      expect(fleet.attest({ ...as("c") }, claim(host))).toBe(false);
    } finally { await a.close(); await b.close(); }
  }, 15000);
});

describe("invite code", () => {
  const base = () => ({ host: "vps.example.com", port: 2222, hostKey: "SHA256:" + "A".repeat(43), user: "join", enrollment: ENROLL,
    inviteId: "i-0123456789abcdef", role: "fallback" as const, expiresAt: 1_800_000_000_000, secret: newInviteSecret() });
  test("[MM11] a code reads back exactly, and nothing incomplete is accepted", () => {
    const code = base();
    const text = encodeInviteCode(code);
    expect(decodeInviteCode(text)).toEqual(code);
    for (const bad of [text.slice(0, -8), text.slice(5), "", "stj1.", `${text}\n`, `${text}=`, "stj1." + Buffer.from("{}").toString("base64url"), 5, null,
      encodeInviteCode({ ...code, hostKey: "" }), encodeInviteCode({ ...code, hostKey: "SHA256:any" }), encodeInviteCode({ ...code, host: "a b" }),
      encodeInviteCode({ ...code, port: 0 }), encodeInviteCode({ ...code, user: "-oProxyCommand=x" }), encodeInviteCode({ ...code, secret: Buffer.alloc(8) })]) {
      expect(decodeInviteCode(bad)).toBeNull();
    }
  });
  test("[MM12] generated and derived keys load in ssh2, differ, and derive the same way from one secret", () => {
    for (let i = 0; i < 50; i++) {
      const key = generateDeviceKey();
      const parsed = utils.parseKey(key.private) as any;
      expect(parsed instanceof Error).toBe(false);
      expect(parsed.getPublicSSH().toString("base64")).toBe(key.body);
      expect(publicKeyBody(key.body)).toBe(true);
    }
    const secret = newInviteSecret();
    const first = inviteCredential(secret);
    const second = inviteCredential(secret);
    expect([first.publicKey, first.proof]).toEqual([second.publicKey, second.proof]);
    expect(inviteCredential(newInviteSecret()).publicKey).not.toBe(first.publicKey);
  });
  test("[MM13] durations and names have firm limits", () => {
    expect([parseTtl("15m"), parseTtl("60s"), parseTtl("24h")]).toEqual([900_000, 60_000, 86_400_000]);
    for (const bad of ["59s", "25h", "0m", "15", "m", "1d", "-5m", "1.5h"]) expect(parseTtl(bad)).toBeNull();
    for (const ok of ["MacBook Pro", "Ana’s Mac", "Estúdio (casa)"]) expect(deviceName(ok)).toBe(true);
    for (const bad of ["", " a", "a ", "x".repeat(41), "a\u001b[31m", "<b>", "a‮b", "\"q\""]) expect(deviceName(bad)).toBe(false);
  });
});

describe("home runtime in a fleet", () => {
  const snap = (revision: number, domains: string[]) => ({ revision, domains });
  function runtime() {
    const files = writeConfig();
    const loaded = loadConfig(files.path, readFileSync, () => files.dir);
    if (!loaded.ok) throw new Error(loaded.message);
    const folder = `${files.path}.domains`;
    mkdirSync(folder, { mode: 0o700 });
    const fp = (c: string) => "SHA256:" + c.repeat(43);
    const start = parseManagedDomainSnapshot(1, ["wikipedia.org"]);
    if (!start.ok) throw new Error();
    let failing = false;
    let failures = 0;
    let attests = 0;
    // Fails only the second write of a change: the list is in use, and its record is not saved.
    const half = () => failing && existsSync(join(folder, "runtime.json")) && JSON.parse(readFileSync(join(folder, "runtime.json"), "utf8")).applying !== null;
    const enrollment = { get directory() { if (!half()) return folder; failures++; return join(folder, "missing"); },
      binding: "b".repeat(64), enrollment: ENROLL, epoch: 1, proxyGeneration: "g", tunnelKey: fp("T"),
      editor: { user: "e", fingerprint: fp("E") }, proxy: { user: "p", fingerprint: fp("P") }, baseline: start.snapshot };
    let view: any;
    const receipts: any[] = [];
    let begins = 0;
    let inspects = 0;
    const no = async () => ({ ok: false, code: "unavailable" } as const);
    const managed = createManagedRun({ enrollment, pollMs: 5, dial: async () => pair()[0], resolve: async () => [], client: {
      inspect: async () => { inspects++; return { ok: true, value: view } as const; }, begin: async () => { begins++; return no(); }, attest: async () => { attests++; return no(); }, propose: no, reconcile: no,
      receipt: async (r) => { receipts.push(r); return { ok: true, value: null } as const; } } });
    const journal = () => existsSync(join(folder, "runtime.json")) ? JSON.parse(readFileSync(join(folder, "runtime.json"), "utf8")).active : null;
    const base = { epoch: 1, proxyGeneration: "g", active: null, activeForMs: 0, lastRevision: 1, state: "activation_unknown", pending: null, history: [], fleet: true };
    const operation = (kind: string, next: string[], phase: string, expected = 1) => ({ operationId: `1.${expected}.${"a".repeat(32)}`, expectedRevision: expected,
      proxyGeneration: "g", phase, intent: { kind }, target: { domains: next, domainsDigest: hashBytes(JSON.stringify(next)), policy: { epoch: 1, revision: 2, routes: next } } });
    const polls = async (n = 3) => { const from = inspects; await until(() => inspects >= from + n); };
    return { managed, set: (v: any) => { view = { ...base, ...v }; }, receipts, journal, begins: () => begins, operation, polls,
      failSave: (on: boolean) => { failing = on; }, saveFailures: () => failures, attests: () => attests };
  }
  test("[MM14] a Mac that was away adopts the server's proven list, and never an older one", async () => {
    const r = runtime();
    r.set({ lastRevision: 5, sync: snap(5, ["instagram.com", "wikipedia.org"]) });
    r.managed.onState("connected");
    try {
      await until(() => r.journal()?.revision === 5);
      r.set({ lastRevision: 3, sync: snap(3, ["evil.com"]) });
      await r.polls();
      expect(r.journal()).toEqual(snap(5, ["instagram.com", "wikipedia.org"]));
    } finally { await r.managed.stop(); }
  });
  test("[MM15] a reorder begun by another Mac is followed and acknowledged; one that changes the list is not", async () => {
    const r = runtime();
    r.set({ state: "pending", pending: r.operation("route", ["evil.com"], "activating") });
    r.managed.onState("connected");
    try {
      await r.polls();
      expect([r.receipts.length, r.journal()]).toEqual([0, null]);
      r.set({ state: "pending", pending: r.operation("route", ["wikipedia.org"], "activating") });
      await until(() => r.receipts.length > 0);
      expect(r.receipts[0]).toMatchObject({ revision: 2, proxyGeneration: "g" });
      expect(r.journal()).toEqual(snap(2, ["wikipedia.org"]));
      expect(r.begins()).toBe(0);
    } finally { await r.managed.stop(); }
  });
  test("[MM42] a Mac that missed a change catches up even after it was published", async () => {
    const r = runtime();
    r.set({ state: "activation_unknown", sync: snap(1, ["wikipedia.org"]), pending: r.operation("route", ["wikipedia.org"], "published") });
    r.managed.onState("connected");
    try {
      await until(() => r.journal()?.revision === 2);
      await r.polls();
      expect(r.receipts).toEqual([]);
    } finally { await r.managed.stop(); }
  });
  test("[MM51] a Mac that applied a change but lost its receipt sends it again after a restart", async () => {
    const r = runtime();
    r.set({ state: "pending", pending: r.operation("route", ["wikipedia.org"], "activating") });
    r.managed.onState("connected");
    try {
      await until(() => r.receipts.length > 0);
      r.managed.onState("reconnecting" as any);
      r.receipts.length = 0;
      r.managed.onState("connected");
      await until(() => r.receipts.length > 0);
      expect(r.receipts[0]).toMatchObject({ revision: 2, operationId: `1.1.${"a".repeat(32)}` });
    } finally { await r.managed.stop(); }
  });
  test("[MM56] a list that could not be saved heals by itself, and the Mac proves nothing until then", async () => {
    const r = runtime();
    const ask = async () => {
      const [near, far] = pair();
      r.managed.handle(far as any);
      near.on("error", () => {});
      near.resume();
      near.write(`CONNECT ${"a".repeat(32)}.live.pac.invalid:443 HTTP/1.1\r\n\r\n`);
      await r.polls(6);
      near.destroy();
    };
    r.set({ lastRevision: 2, sync: snap(2, ["instagram.com"]) });
    r.failSave(true);
    r.managed.onState("connected");
    try {
      await until(() => r.saveFailures() > 1);
      await ask();
      expect([r.journal().revision, r.attests()]).toEqual([1, 0]);
      r.failSave(false);
      await until(() => r.journal()?.revision === 2);
      await ask();
      expect(r.attests()).toBeGreaterThan(0);
    } finally { r.failSave(false); await r.managed.stop(); }
  });
  test("[MM16] without the fleet marker an unfinished change of another session is never followed", async () => {
    const r = runtime();
    r.set({ fleet: undefined, state: "pending", pending: r.operation("route", ["wikipedia.org"], "activating") });
    r.managed.onState("connected");
    try {
      await r.polls();
      expect([r.receipts.length, r.journal()]).toEqual([0, null]);
    } finally { await r.managed.stop(); }
  });
});

describe("modes", () => {
  test("[MM17] no file is active; anything unreadable is monitor", () => {
    const { path, dir } = writeConfig();
    expect(readMode(path)).toBe("active");
    writeMode(path, "monitor");
    expect(readMode(path)).toBe("monitor");
    expect(statSync(modePath(path)).mode & 0o777).toBe(0o600);
    writeMode(path, "active");
    expect(readMode(path)).toBe("active");
    for (const bad of ["", "{", "null", '{"version":1,"mode":"on"}', '{"version":2,"mode":"active"}']) {
      writeFileSync(modePath(path), bad);
      expect(readMode(path)).toBe("monitor");
    }
    writeMode(path, "active");
    chmodSync(modePath(path), 0o666);
    expect(readMode(path)).toBe("monitor");
  });
  test("[SEC-010] monitor asks for no forward; switching a live run binds and releases without a restart", async () => {
    const s = await setup();
    writeMode(s.path, "monitor");
    let stop = () => {};
    const { io } = testIo({ modePollMs: 10, heartbeatMs: 50, onSignal: (f) => { stop = f; } });
    const running = main(["run", "--config", s.path], io);
    const set = (mode: string) => cli(["mode", "--set", mode, "--json", "--config", s.path], { modeWaitMs: 4000 });
    try {
      await until(() => readState(s.statePath)?.state === "monitor");
      await new Promise((r) => setTimeout(r, 100));
      expect(s.ssh.requests).toEqual([]);
      expect(s.ssh.auth).toEqual([]);
      const status = await cli(["status", "--json", "--config", s.path]);
      expect([status.code, status.json().state, status.json().thisDevice.mode]).toEqual([0, "monitor", "monitor"]);
      const on = await set("active");
      expect([on.code, on.json()]).toEqual([0, { ok: true, command: "mode", configPath: s.path, mode: "active", applied: true, running: true }]);
      await until(() => readState(s.statePath)?.state === "connected");
      expect((await set("monitor")).json().applied).toBe(true);
      await until(() => s.ssh.requests.some((r) => r.name === "cancel-tcpip-forward"));
      const doctor = (await cli(["doctor", "--json", "--config", s.path], { dial: localDial })).json();
      expect(doctor.hops.find((h: any) => h.hop === "forward")).toMatchObject({ skipped: true });
      expect(doctor.hops.find((h: any) => h.hop === "egress")).toMatchObject({ skipped: true });
      expect(s.ssh.requests.filter((r) => r.name === "tcpip-forward")).toHaveLength(1);
    } finally {
      stop();
      expect(await running).toBe(0);
      await s.ssh.close();
    }
    expect(readState(s.statePath)?.state).toBe("stopped");
  }, 20000);
  test("[MM18] mode without a run is saved and reported as not running", async () => {
    const { path } = writeConfig();
    const set = await cli(["mode", "--set", "monitor", "--json", "--config", path]);
    expect([set.code, set.json().mode, set.json().running, set.json().applied]).toEqual([0, "monitor", false, true]);
    expect((await cli(["mode", "--json", "--config", path])).json().mode).toBe("monitor");
    expect((await cli(["mode", "--set", "off", "--json", "--config", path])).code).toBe(2);
  });
});

// A whole server in one process: pinned SSH, one account per role, and the real registry behind it.
function liveRun(files: { path: string; statePath: string }, failing: unknown = null) {
  const { server, remotePort } = JSON.parse(readFileSync(files.path, "utf8"));
  const now = new Date().toISOString();
  writeFileSync(files.statePath, JSON.stringify({ version: 1, pid: process.pid, state: "connected", reason: null, since: now, retryAt: null,
    server: { host: server.host, port: server.port }, remotePort, updatedAt: now, failing }));
}

async function fleetServer(options: { old?: boolean; down?: boolean } = {}) {
  const portA = await freePort();
  const portB = await freePort();
  const f = registryFixture({ ports: [portA, portB] });
  const home = keyPair(), editorA = keyPair(), proxyA = keyPair(), host = keyPair();
  const blob = (text: string) => (utils.parseKey(text) as any).getPublicSSH().toString("base64");
  writeFileSync(join(f.keysDir, "home-a-fwd"), `${keyPrefix(portA)}ssh-ed25519 ${blob(home.public)}\n`);
  writeFileSync(join(f.keysDir, "home-a-edit"), `restrict ssh-ed25519 ${blob(editorA.public)}\n`);
  writeFileSync(join(f.keysDir, "home-a-rcpt"), `restrict ssh-ed25519 ${blob(proxyA.public)}\n`);
  const conns = new Set<Connection>();
  let drops = 0;
  let joining: (() => void) | undefined;
  const forwards: [string, number][] = [];
  const server = new Server({ hostKeys: [host.private] }, (conn) => {
    conns.add(conn);
    conn.on("error", () => {});
    let user = "";
    conn.on("authentication", (ctx) => {
      const keys = f.file(ctx.username)?.trim().split("\n").map((l) => l.split(" ").at(-1)) ?? [];
      if (ctx.method !== "publickey" || !keys.includes(ctx.key.data.toString("base64"))) return ctx.reject(["publickey"]);
      user = ctx.username;
      ctx.accept();
    });
    conn.on("ready", () => {
      conn.on("request", (accept, reject, name, info) => {
        const allowed = /permitlisten="127\.0\.0\.1:(\d+)"/.exec(f.file(user) ?? "")?.[1];
        if (name === "cancel-tcpip-forward") return accept?.();
        if (String(info.bindPort) !== allowed) return reject?.();
        forwards.push([user, info.bindPort]);
        accept?.();
      });
      conn.on("session", (accept, reject) => {
        if (user.endsWith("-fwd")) return reject?.();
        accept().on("exec", (allow, no, info) => {
          const verb = DOMAIN_VERBS.find((v: DomainVerb) => DOMAIN_COMMANDS[v] === info.command);
          if (!verb) return no();
          const channel = allow();
          if (options.old && isDeviceVerb(verb)) { channel.exit(1); return channel.end(); }
          let data = "";
          channel.on("data", (c: Buffer) => data += c);
          channel.on("end", () => {
            const identity = user === "join" ? { role: "joiner", enrollment: ENROLL, epoch: 1 } as const
              : { role: "editor", enrollment: ENROLL, epoch: 1, slot: user.slice(0, 6) } as const;
            const out = options.down ? { ok: false, code: "unavailable" } : isDeviceVerb(verb) ? f.registry.dispatch(identity, verb, JSON.parse(data), f.fleet) : { ok: false, code: "not_ready" };
            if (verb === "join") { joining?.(); joining = undefined; }
            if (verb === "join" && drops-- > 0) return conn.end();
            channel.exit(0);
            channel.end(JSON.stringify(out) + "\n");
          });
        });
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { createHash } = await import("node:crypto");
  const hostKey = "SHA256:" + createHash("sha256").update(Buffer.from(blob(host.public), "base64")).digest("base64").replace(/=+$/, "");
  const files = writeConfig((c) => { c.server = { host: "127.0.0.1", port: (server.address() as net.AddressInfo).port, user: "home-a-fwd", hostKey }; c.remotePort = portA; });
  writeFileSync(files.keyPath, home.private);
  const loaded = loadConfig(files.path, readFileSync, () => files.dir);
  if (!loaded.ok) throw new Error(loaded.message);
  const { enrollmentBinding, managedKeyFingerprint } = await import("../src/domain-enrollment");
  mkdirSync(`${files.path}.domains`, { mode: 0o700 });
  writeFileSync(`${files.path}.domains/editor.key`, editorA.private, { mode: 0o600 });
  writeFileSync(`${files.path}.domains/proxy.key`, proxyA.private, { mode: 0o600 });
  writeFileSync(`${files.path}.domains.json`, JSON.stringify({ version: 1, enrollment: ENROLL, epoch: 1, proxyGeneration: "gen-1",
    binding: enrollmentBinding(files.path, loaded.config), tunnelKey: managedKeyFingerprint(Buffer.from(home.private)),
    editor: { user: "home-a-edit", fingerprint: managedKeyFingerprint(Buffer.from(editorA.private)) },
    proxy: { user: "home-a-rcpt", fingerprint: managedKeyFingerprint(Buffer.from(proxyA.private)) },
    baseline: { revision: 4, domains: DOMAINS } }), { mode: 0o600 });
  // Both Macs' egress checks reach a local stand-in, never the internet.
  const io = { dial: (_a: string, _p: number) => localDial("127.0.0.1", (server.address() as net.AddressInfo).port), resolve: async () => ["203.0.114.7"] };
  const first = (argv: string[]) => cli([...argv, "--json", "--config", files.path], io);
  const secondPath = join(tmp(), "nested", "config.json");
  const second = (argv: string[], env = {}) => cli([...argv, "--json", "--config", secondPath], { ...io, env });
  return { ...f, f, files, first, second, secondPath, hostKey, forwards, loseReplies: (n: number) => { drops = n; }, onJoin: (run: () => void) => { joining = run; },
    close: async () => { for (const c of conns) c.end(); await new Promise<void>((r) => server.close(() => r())); } };
}

describe("pairing and the CLI end to end", () => {
  test("[MM19] invite then join: fresh 0600 keys, pinned host, atomic files, doctor, and both Macs see each other", async () => {
    const s = await fleetServer();
    try {
      const invited = await s.first(["devices", "invite", "--name", "MacBook Pro", "--role", "fallback", "--ttl", "10m"]);
      expect(invited.code).toBe(0);
      const { code, joinCommand, invite } = invited.json();
      expect(joinCommand).toBe(`SOCIAL_TUNNEL_JOIN_CODE=${code} social-tunnel join`);
      expect(invite).toMatchObject({ name: "MacBook Pro", role: "fallback", slot: "home-b" });
      expect(decodeInviteCode(code)?.hostKey).toBe(s.hostKey);
      s.live.add("home-a");
      const joined = await s.second(["join", "--code", code]);
      expect([joined.code, joined.json().joined, joined.json().ok]).toEqual([0, true, true]);
      expect(joined.json().doctor.hops.map((h: any) => h.hop)).toEqual(["config", "key", "server_reachable", "ssh_auth", "forward", "lockdown", "egress", "authority", "peer:home-a", "route", "consumer"]);
      const config = JSON.parse(readFileSync(s.secondPath, "utf8"));
      expect(config).toMatchObject({ server: { user: "home-b-fwd", hostKey: s.hostKey }, remotePort: invite.port, domains: DOMAINS });
      const folder = `${s.secondPath}.domains`;
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      for (const name of ["tunnel.key", "editor.key", "proxy.key"]) expect(statSync(join(folder, name)).mode & 0o777).toBe(0o600);
      expect([existsSync(join(folder, "join.json")), existsSync(join(folder, "joined.json"))]).toEqual([false, true]);
      expect(captureDomainSelection(s.secondPath, () => "/")?.enrollment?.baseline.domains).toEqual(DOMAINS);
      expect(s.forwards.every(([user, port]) => user !== "home-b-fwd" || port === invite.port)).toBe(true);
      // Nothing private is printed.
      const secrets = ["tunnel.key", "editor.key", "proxy.key"].map((n) => readFileSync(join(folder, n), "utf8").split("\n")[1]!);
      for (const secret of [...secrets, code]) expect(joined.stdout + joined.stderr).not.toContain(secret);
      const list = await s.second(["devices", "list"]);
      expect(list.json()).toMatchObject({ ok: true, command: "devices", action: "list", freeSlots: 0 });
      expect(list.json().devices.map((d: any) => [d.name, d.role, d.state, d.self])).toEqual([["Mac 1", "primary", "active", false], ["MacBook Pro", "fallback", "offline", true]]);
      const status = (await s.first(["status"])).json();
      expect(status).toMatchObject({ thisDevice: { name: "Mac 1", state: "active", role: "primary" }, peers: [{ name: "MacBook Pro" }],
        activeRoute: { name: "Mac 1", proven: false }, vps: { managed: true, reachable: true, error: null } });
      const again = await s.second(["join", "--code", code]);
      expect([again.code, again.json().error.code]).toEqual([2, "already_configured"]);
    } finally { await s.close(); }
  }, 30000);
  test("[MM20] promote and revoke from any Mac; a revoked Mac is told so", async () => {
    const s = await fleetServer();
    try {
      const { code } = (await s.first(["devices", "invite", "--name", "B", "--role", "fallback"])).json();
      await s.second(["join", "--mode", "monitor"], { SOCIAL_TUNNEL_JOIN_CODE: code });
      expect(readMode(s.secondPath)).toBe("monitor");
      const id = (await s.second(["devices", "list"])).json().devices.find((d: any) => d.self).id;
      const promoted = await s.second(["devices", "promote", id]);
      expect(promoted.json()).toMatchObject({ ok: true, action: "promote", route: { state: "pending" }, devices: [{ id, role: "primary" }, { role: "fallback" }] });
      expect((await s.first(["devices", "revoke", id])).json().devices).toHaveLength(1);
      const cut = await s.second(["devices", "list"]);
      expect([cut.code, cut.json().error.code]).toEqual([10, "unauthorized"]);
      const status = await s.second(["status"]);
      expect(status.json().vps).toMatchObject({ managed: true, reachable: false, error: "unauthorized" });
    } finally { await s.close(); }
  }, 30000);
  test("[MM43] a revoked Mac leaves and joins again with a new invite; a hand-made setup is never removed", async () => {
    const s = await fleetServer();
    try {
      const invite = async () => (await s.first(["devices", "invite", "--name", "B", "--role", "fallback"])).json().code;
      await s.second(["join"], { SOCIAL_TUNNEL_JOIN_CODE: await invite() });
      const id = (await s.second(["devices", "list"])).json().devices.find((d: any) => d.self).id;
      expect((await s.first(["devices", "revoke", id])).code).toBe(0);
      const refused = await s.second(["join"], { SOCIAL_TUNNEL_JOIN_CODE: await invite() });
      expect(refused.json().error.code).toBe("already_configured");
      const stray = `${s.secondPath}.domains/notes.txt`;
      writeFileSync(stray, "mine");
      expect((await s.second(["leave"])).json().error.code).toBe("unsafe_directory");
      expect(existsSync(s.secondPath)).toBe(true);
      rmSync(stray);
      // What a Mac that has run leaves in the folder.
      for (const name of ["live.json", "runtime.json", ".snapshot-0a"]) writeFileSync(`${s.secondPath}.domains/${name}`, "{}", { mode: 0o600 });
      expect((await s.second(["leave"])).code).toBe(0);
      for (const path of [s.secondPath, `${s.secondPath}.domains`, `${s.secondPath}.domains.json`]) expect(existsSync(path)).toBe(false);
      // A join that stopped right after making the folder does not block the next one.
      mkdirSync(`${s.secondPath}.domains`, { mode: 0o700 });
      const pending = (await s.first(["devices", "list"])).json().invites[0].id;
      expect((await s.first(["devices", "revoke", pending])).json().invites).toEqual([]);
      await s.second(["join"], { SOCIAL_TUNNEL_JOIN_CODE: await invite() });
      expect(existsSync(s.secondPath)).toBe(true);
      expect((await s.first(["leave"])).json().error.code).toBe("not_joined");
      expect(existsSync(s.files.path)).toBe(true);
    } finally { await s.close(); }
  }, 30000);
  test("[MM52] leave never deletes keys made by hand, and an interrupted leave can be repeated", async () => {
    const { path } = writeConfig();
    const folder = `${path}.domains`;
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(join(folder, "editor.key"), "mine", { mode: 0o600 });
    writeFileSync(`${path}.domains.json`, "{}", { mode: 0o600 });
    const leave = async () => (await cli(["leave", "--json", "--config", path])).json();
    expect((await leave()).error.code).toBe("not_joined");
    const hand = readFileSync(path, "utf8");
    rmSync(path);
    expect((await leave()).error.code).toBe("not_joined");
    symlinkSync(join(folder, "offline"), path);
    expect((await leave()).error.code).toBe("not_joined");
    rmSync(path);
    writeFileSync(path, hand, { mode: 0o600 });
    expect(readFileSync(join(folder, "editor.key"), "utf8")).toBe("mine");
    // Only the record is left of a join whose leave was stopped.
    rmSync(path);
    rmSync(join(folder, "editor.key"));
    writeFileSync(join(folder, "joined.json"), JSON.stringify({ version: 1, inviteId: "i-00000000000000aa" }), { mode: 0o600 });
    // Not while a join is using the same files.
    writeFileSync(`${path}.join.lock`, `${process.pid}\n`, { mode: 0o600 });
    expect((await leave()).error.code).toBe("running");
    expect(existsSync(join(folder, "joined.json"))).toBe(true);
    rmSync(`${path}.join.lock`);
    // Nor while a run that has not written its state yet holds the directory.
    const runLock = join(dirname(path), "run.lock");
    writeFileSync(runLock, `${process.pid}\n`, { mode: 0o600 });
    expect((await leave()).error.code).toBe("running");
    expect(existsSync(join(folder, "joined.json"))).toBe(true);
    rmSync(runLock);
    expect((await leave()).ok).toBe(true);
    expect([existsSync(runLock), existsSync(`${path}.join.lock`)]).toEqual([false, false]);
    expect([existsSync(folder), existsSync(`${path}.domains.json`)]).toEqual([false, false]);
  });
  test("[MM53] two joins at once: the second is refused and the first keeps its keys; a cut-short key is remade", async () => {
    const s = await fleetServer();
    try {
      const code = (await s.first(["devices", "invite", "--name", "B", "--role", "fallback"])).json().code;
      mkdirSync(dirname(s.secondPath), { recursive: true, mode: 0o700 });
      const lock = `${s.secondPath}.join.lock`;
      writeFileSync(lock, `${process.pid}\n`, { mode: 0o600 });
      const busy = await s.second(["join"], { SOCIAL_TUNNEL_JOIN_CODE: code });
      expect([busy.code, busy.json().error.code]).toEqual([2, "running"]);
      expect(existsSync(`${s.secondPath}.domains`)).toBe(false);
      rmSync(lock);
      mkdirSync(`${s.secondPath}.domains`, { mode: 0o700 });
      writeFileSync(`${s.secondPath}.domains/join.json`, JSON.stringify({ version: 1, inviteId: decodeInviteCode(code)!.inviteId }), { mode: 0o600 });
      writeFileSync(`${s.secondPath}.domains/tunnel.key`, "", { mode: 0o600 });
      // No Mac is running, and the join still counts as done.
      const joined = await s.second(["join"], { SOCIAL_TUNNEL_JOIN_CODE: code });
      expect([joined.code, joined.json().ok]).toEqual([0, true]);
      expect(existsSync(lock)).toBe(false);
      expect((await s.second(["devices", "list"])).code).toBe(0);
    } finally { await s.close(); }
  }, 30000);
  test("[MM57] keys the server accepted are never replaced by another invite, and the same invite still finishes", async () => {
    const s = await fleetServer();
    try {
      const code = (await s.first(["devices", "invite", "--name", "B", "--role", "fallback"])).json().code;
      const id = decodeInviteCode(code)!.inviteId;
      const folder = `${s.secondPath}.domains`;
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const record = (name: string, inviteId: string) =>
        writeFileSync(join(folder, name), JSON.stringify({ version: 1, inviteId }), { mode: 0o600 });
      record("join.json", "i-00000000000000aa");
      record("joined.json", "i-00000000000000aa");
      writeFileSync(join(folder, "editor.key"), "enrolled", { mode: 0o600 });
      const other = await s.second(["join"], { SOCIAL_TUNNEL_JOIN_CODE: code });
      expect(other.json().error.code).toBe("unsafe_directory");
      expect(readFileSync(join(folder, "editor.key"), "utf8")).toBe("enrolled");
      rmSync(join(folder, "editor.key"));
      record("join.json", id);
      record("joined.json", id);
      expect((await s.second(["join"], { SOCIAL_TUNNEL_JOIN_CODE: code })).json().ok).toBe(true);
    } finally { await s.close(); }
  }, 30000);
  test("[MM70] a join whose last step fails puts back the domain file and the mode it replaced", async () => {
    const s = await fleetServer();
    try {
      const { code } = (await s.first(["devices", "invite", "--name", "B", "--role", "fallback"])).json();
      mkdirSync(dirname(s.secondPath), { recursive: true, mode: 0o700 });
      const metadata = `${s.secondPath}.domains.json`;
      writeFileSync(metadata, "before", { mode: 0o600 });
      writeMode(s.secondPath, "monitor");
      // A config made by hand appears while the server answers.
      s.onJoin(() => writeFileSync(s.secondPath, "by hand", { mode: 0o600 }));
      const lost = await s.second(["join", "--mode", "active"], { SOCIAL_TUNNEL_JOIN_CODE: code });
      expect(lost.json().error.code).toBe("already_configured");
      expect(readFileSync(s.secondPath, "utf8")).toBe("by hand");
      expect([readFileSync(metadata, "utf8"), readMode(s.secondPath)]).toEqual(["before", "monitor"]);
      // A mode file others could write meant monitor. Putting it back must not make it trusted.
      rmSync(s.secondPath);
      writeFileSync(modePath(s.secondPath), JSON.stringify({ version: 1, mode: "active" }));
      chmodSync(modePath(s.secondPath), 0o666);
      s.onJoin(() => writeFileSync(s.secondPath, "by hand", { mode: 0o600 }));
      await s.second(["join", "--mode", "active"], { SOCIAL_TUNNEL_JOIN_CODE: code });
      expect(readMode(s.secondPath)).toBe("monitor");
      // With nothing there before, nothing is left either.
      for (const path of [metadata, modePath(s.secondPath), s.secondPath]) rmSync(path);
      s.onJoin(() => writeFileSync(s.secondPath, "by hand", { mode: 0o600 }));
      await s.second(["join", "--mode", "monitor"], { SOCIAL_TUNNEL_JOIN_CODE: code });
      expect([existsSync(metadata), existsSync(modePath(s.secondPath))]).toEqual([false, false]);
      rmSync(s.secondPath);
      expect((await s.second(["join"], { SOCIAL_TUNNEL_JOIN_CODE: code })).json().joined).toBe(true);
    } finally { await s.close(); }
  }, 30000);
  test("[MM71] a second invite never deletes keys the server may have accepted, and a refused one blocks nothing", async () => {
    const s = await fleetServer();
    try {
      const invite = async () => (await s.first(["devices", "invite", "--name", "B", "--role", "fallback"])).json();
      const join_ = async (code: string) => (await s.second(["join"], { SOCIAL_TUNNEL_JOIN_CODE: code })).json();
      const key = () => readFileSync(`${s.secondPath}.domains/tunnel.key`, "utf8");
      // Refused before the server kept anything: the next invite starts over.
      const cancelled = await invite();
      await s.first(["devices", "revoke", cancelled.invite.id]);
      expect((await join_(cancelled.code)).error.code).toBe("invite_invalid");
      // Never sent: the server could not be reached.
      const gone = decodeInviteCode((await invite()).code)!;
      expect((await join_(encodeInviteCode({ ...gone, port: await freePort() }))).error.code).toBe("unavailable");
      await s.first(["devices", "revoke", gone.inviteId]);
      const { code } = await invite();
      s.loseReplies(1);
      expect((await join_(code)).error.code).toBe("unavailable");
      const sent = key();
      const other = encodeInviteCode({ ...decodeInviteCode(code)!, inviteId: "i-00000000000000ee" });
      expect((await join_(other)).error.code).toBe("unsafe_directory");
      expect(key()).toBe(sent);
      // A refusal after a lost reply proves nothing: the first try may have enrolled these keys.
      const id = (await s.first(["devices", "list"])).json().devices.find((d: any) => !d.self).id;
      await s.first(["devices", "revoke", id]);
      expect((await join_(code)).error.code).toBe("invite_invalid");
      expect((await join_(other)).error.code).toBe("unsafe_directory");
      expect(key()).toBe(sent);
      // The way out is explicit.
      expect((await s.second(["leave"])).code).toBe(0);
      expect((await join_((await invite()).code)).joined).toBe(true);
    } finally { await s.close(); }
  }, 30000);
  test("[MM72] run reads its files again once it holds the lock, so a leave in between is seen", async () => {
    const s = await fleetServer();
    try {
      const { code } = (await s.first(["devices", "invite", "--name", "B", "--role", "fallback"])).json();
      await s.second(["join"], { SOCIAL_TUNNEL_JOIN_CODE: code });
      const { keyPath } = JSON.parse(readFileSync(s.secondPath, "utf8"));
      let left: string | undefined;
      const run = await cli(["run", "--json", "--config", s.secondPath], { readFile: (path) => {
        const bytes = readFileSync(path);
        if ((path === keyPath || typeof path === "number") && left === undefined) left = leaveServer(s.secondPath, () => "/nonexistent-home");
        return bytes;
      } });
      expect(left).toBe("left");
      expect([run.code, run.json().error.code]).toEqual([2, "config_invalid"]);
      expect(existsSync(join(dirname(s.secondPath), "run.lock"))).toBe(false);
    } finally { await s.close(); }
  }, 30000);
  test("[MM73] a run started during a leave says so, and keeps the code the app waits on", async () => {
    const files = writeConfig();
    const lock = join(files.dir, "run.lock");
    writeFileSync(lock, `${process.pid}\n`, { mode: 0o600 });
    const run = async () => (await cli(["run", "--json", "--config", files.path])).json().error;
    expect((await run()).message).toContain("social-tunnel run (pid");
    writeFileSync(`${files.path}.join.lock`, `${process.pid}\n`, { mode: 0o600 });
    const during = await run();
    expect(during.code).toBe("already_running");
    expect(during.message).toBe("A leave is running on this Mac. Wait for it to finish.");
    // A join by some other process does not turn a live run into a leave.
    writeFileSync(`${files.path}.join.lock`, `${process.ppid}\n`, { mode: 0o600 });
    expect((await run()).message).toContain("social-tunnel run (pid");
  });
  test("[RT14] doctor shows the consumer hop as ok, failed with the matching fix, or skipped when unknown, absent or stale", async () => {
    const s = await fleetServer();
    try {
      s.live.add("home-a");
      liveRun(s.files);
      const doctor = async (consumer: ConsumerView | null) => {
        s.consumer.current = consumer;
        const out = await s.first(["doctor"]);
        return { code: out.code, hop: out.json().hops.find((h: any) => h.hop === "consumer"), last: out.json().hops.at(-1).hop };
      };
      const absent = await doctor(null);
      expect([absent.code, absent.last]).toEqual([0, "consumer"]);
      expect(absent.hop).toMatchObject({ ok: false, skipped: true });
      expect(await doctor({ state: "ok", reason: "none", ageSeconds: 900 })).toMatchObject({ code: 0, hop: { ok: true, skipped: false } });
      expect(await doctor({ state: "ok", reason: "none", ageSeconds: 901 })).toMatchObject({ code: 0, hop: { ok: false, skipped: true } });
      expect(await doctor({ state: "unknown", reason: "tunnel_down", ageSeconds: 10 })).toMatchObject({ code: 0, hop: { ok: false, skipped: true } });
      const blocked = await doctor({ state: "failed", reason: "consumer_blocked", ageSeconds: 10 });
      expect(blocked).toMatchObject({ code: 10, hop: { ok: false, skipped: false } });
      expect(blocked.hop.fix).toContain("consumer sandbox's firewall");
      const misconfigured = await doctor({ state: "failed", reason: "invalid_config", ageSeconds: 10 });
      expect(misconfigured).toMatchObject({ code: 10, hop: { ok: false, skipped: false } });
      expect(misconfigured.hop.fix).toContain("health.conf");
      expect(misconfigured.hop.fix).not.toContain("firewall");
      // A stale failure is not reported as a failure.
      expect(await doctor({ state: "failed", reason: "consumer_blocked", ageSeconds: 901 })).toMatchObject({ code: 0, hop: { skipped: true } });
    } finally { await s.close(); }
  }, 30000);
  test("[MM65] doctor skips the Mac list when a single Mac's tunnel is off, and reports it when it is on", async () => {
    const s = await fleetServer({ down: true });
    try {
      const authority = async () => (await s.first(["doctor"])).json().hops.find((h: any) => h.hop === "authority");
      expect(await authority()).toMatchObject({ skipped: true, detail: "not checked: this Mac's tunnel is not running" });
      liveRun(s.files);
      expect(await authority()).toMatchObject({ ok: false, skipped: false });
    } finally { await s.close(); }
  });
  test("[MM66] doctor blames a stuck run for a site that only the run's live list has", async () => {
    const s = await fleetServer();
    try {
      const loaded = loadConfig(s.files.path, readFileSync, () => s.files.dir);
      if (!loaded.ok) throw new Error(loaded.message);
      const { readDomainEnrollment, writeDomainLocal } = await import("../src/domain-enrollment");
      const enrollment = readDomainEnrollment(s.files.path, loaded.config)!;
      liveRun(s.files, { since: new Date().toISOString(), host: "wipo.int", error: "ECONNREFUSED" });
      const egress = async () => (await s.first(["doctor"])).json().hops.find((h: any) => h.hop === "egress");
      expect(await egress()).toMatchObject({ ok: true });
      writeDomainLocal(enrollment, "state", { version: 1, binding: enrollment.binding, enrollment: enrollment.enrollment, epoch: enrollment.epoch,
        generation: enrollment.proxyGeneration, pid: process.pid, at: Date.now(), expiresAt: Date.now() + 5000, active: { revision: 5, domains: ["wipo.int"] } });
      expect(await egress()).toMatchObject({ ok: false, skipped: false });
    } finally { await s.close(); }
  });
  // The app's Rust tests read this file, so they parse what the CLI really prints.
  // After a deliberate change: ST_UPDATE_REPLIES=1 bun test tests/devices.test.ts -t MM68
  test("[MM68] the replies the app's tests use are the ones the CLI prints", async () => {
    const s = await fleetServer();
    try {
      const seen: Record<string, { exit: number; body: any }> = {};
      const names = new Map<string, string>();
      const [portA, portB] = [...s.f.fleet.ports];
      const stable = (text: string) => names.get(text) ?? text;
      const keep = (name: string, r: { code: number; json: () => any }) => {
        const body = r.json();
        if (body.code) Object.assign(body, { code: "stj1.ab-_", joinCommand: body.joinCommand.replace(body.code, "stj1.ab-_") });
        if (body.configPath) body.configPath = "/c";
        delete body.doctor;
        delete body.server;
        seen[name] = { exit: r.code, body: JSON.parse(JSON.stringify(body, (key, v) => key === "expiresAt" ? "2027-01-01T00:00:00.000Z"
          : typeof v === "string" && /^[di]-[0-9a-f]{16}$/.test(v) ? stable(v) : typeof v === "number" && v === portA ? 8888 : typeof v === "number" && v === portB ? 8889 : v)) };
        return r.json();
      };
      const self = (await s.first(["devices", "list"])).json().devices[0].id;
      names.set(self, "d-00000000000000aa");
      const made = (await s.first(["devices", "invite", "--name", "MacBook", "--role", "fallback"]));
      names.set(made.json().invite.id, "i-00000000000000aa");
      keep("invite", made);
      keep("list-invited", await s.first(["devices", "list"]));
      const joined = await s.second(["join"], { SOCIAL_TUNNEL_JOIN_CODE: made.json().code });
      const other = joined.json().device.id;
      names.set(other, "d-00000000000000bb");
      keep("join", joined);
      keep("list", await s.first(["devices", "list"]));
      keep("promote", await s.first(["devices", "promote", other]));
      keep("revoke", await s.first(["devices", "revoke", other]));
      keep("revoke-unknown", await s.first(["devices", "revoke", "d-00000000000000ff"]));
      keep("mode", await s.first(["mode", "--set", "monitor"]));
      keep("join-used", await cli(["join", "--code", made.json().code, "--json", "--config", join(tmp(), "config.json")]));
      const file = join(import.meta.dir, "../app/src-tauri/tests/fixtures/cli-replies.json");
      if (process.env.ST_UPDATE_REPLIES) writeFileSync(file, JSON.stringify(seen, null, 2) + "\n");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(seen);
    } finally { await s.close(); }
  }, 30000);
  test("[MM54] a server from before device commands reads as a single-Mac server, not as broken", async () => {
    const s = await fleetServer({ old: true });
    try {
      const list = await s.first(["devices", "list"]);
      expect(list.json().error.code).toBe("setup_required");
    } finally { await s.close(); }
  });
  test("[MM21] a join whose reply was lost finishes with the same keys; a used code fails on another Mac", async () => {
    const s = await fleetServer();
    try {
      const { code } = (await s.first(["devices", "invite", "--name", "B", "--role", "fallback"])).json();
      s.loseReplies(1);
      const lost = await s.second(["join", "--code", code]);
      expect([lost.code, lost.json().error.code]).toEqual([10, "unavailable"]);
      expect(existsSync(s.secondPath)).toBe(false);
      const keys = readFileSync(`${s.secondPath}.domains/tunnel.key`);
      await s.second(["join", "--code", code]);
      expect(readFileSync(`${s.secondPath}.domains/tunnel.key`)).toEqual(keys);
      expect(existsSync(s.secondPath)).toBe(true);
      const third = join(tmp(), "config.json");
      const reuse = await cli(["join", "--code", code, "--json", "--config", third]);
      expect([reuse.code, reuse.json().error.code]).toEqual([2, "invite_invalid"]);
      expect(existsSync(third)).toBe(false);
    } finally { await s.close(); }
  }, 30000);
  test("[SEC-011] join never trusts a host key that differs from the code's", async () => {
    const s = await fleetServer();
    try {
      const { code } = (await s.first(["devices", "invite", "--name", "B", "--role", "fallback"])).json();
      const forged = encodeInviteCode({ ...decodeInviteCode(code)!, hostKey: "SHA256:" + "B".repeat(43) });
      const result = await s.second(["join", "--code", forged]);
      expect([result.code, result.json().error.code]).toEqual([13, "host_key_mismatch"]);
      expect(existsSync(s.secondPath)).toBe(false);
      expect(s.devices()).toHaveLength(1);
    } finally { await s.close(); }
  }, 30000);
  test("[MM22] bad usage exits 2 at once and unmanaged setups answer setup_required", async () => {
    const { path } = writeConfig();
    for (const argv of [["devices"], ["devices", "invite"], ["devices", "invite", "--name", "x"], ["devices", "invite", "--name", "x", "--role", "boss"],
      ["devices", "invite", "--name", "x", "--role", "primary", "--ttl", "9d"], ["devices", "list", "--name", "x"], ["devices", "promote"],
      ["devices", "list", "extra"], ["mode", "--set"], ["status", "--code", "x"], ["run", "--set", "monitor"], ["join", "--mode", "fast", "--code", "x"]]) {
      expect([argv, (await cli([...argv, "--config", path])).code]).toEqual([argv, 2]);
    }
    const none = await cli(["devices", "list", "--json", "--config", path]);
    expect([none.code, none.json().error.code]).toEqual([10, "setup_required"]);
    const fresh = join(tmp(), "c.json");
    const bad = await cli(["join", "--code", "nonsense", "--json", "--config", fresh]);
    expect([bad.code, bad.json().error.code, existsSync(`${fresh}.domains`)]).toEqual([2, "invalid_code", false]);
    expect((await cli(["join", "--json", "--config", fresh])).json().error.code).toBe("invalid_code");
  });
  test("[SEC-012] a joiner credential cannot send any other command", async () => {
    const client = domainRoleClient("joiner", { host: "127.0.0.1", port: 1, user: "join", hostKey: "x", key: Buffer.alloc(0) });
    for (const verb of ["status", "invite", "promote", "revoke", "heartbeat"] as const) expect(await client.device(verb)).toEqual({ ok: false, code: "unauthorized" });
    expect(await client.inspect()).toEqual({ ok: false, code: "unauthorized" });
  });
});
