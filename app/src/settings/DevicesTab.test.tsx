import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { doctor, notSetUp, snapshot, unreadable } from "../fixtures";
import replies from "../../src-tauri/tests/fixtures/cli-replies.json";
import { stopWords } from "../route";
import { installIpc } from "../test-support";
import type { Device, Fleet, Snapshot, View } from "../types";
import { Settings } from "./Settings";

const device = (over: Partial<Device>): Device => ({
  id: "d-00000000000000aa", name: "Mac Studio", slot: "home-a", port: 8888, priority: 1, role: "primary", state: "active",
  lastHeartbeat: new Date(Date.now() - 5000).toISOString(), lastProof: null, self: true, ...over,
});
const BOOK = device({ id: "d-00000000000000bb", name: "MacBook", slot: "home-b", port: 8889, priority: 2, role: "fallback", state: "standby", self: false });
const fleet = (over: Partial<Fleet> = {}): Fleet => ({
  devices: [device({}), BOOK], invites: [], activeDevice: "d-00000000000000aa", activeProven: true,
  route: { state: "applied", ports: [8888, 8889] }, domains: { revision: 3, count: 2 }, freeSlots: 1, ...over,
});
function managed(over: Partial<Snapshot> = {}, status: Partial<NonNullable<Snapshot["status"]>> = {}): Snapshot {
  const base = snapshot(over);
  return { ...base, status: { ...base.status!, mode: "active", managedDomains: { state: "activation_unknown", active: null, pending: null }, ...status } };
}
async function open(snap: Snapshot | null, answers: Record<string, (args: unknown) => unknown> = {}, view: View = "devices") {
  const all: Record<string, (args: unknown) => unknown> = { get_devices: () => fleet(), ...answers };
  // Like the app: a list that was read reaches the window as a snapshot before the call returns.
  for (const name of ["get_devices", "promote_device", "revoke_device"]) {
    const answer = all[name];
    if (answer) all[name] = (args) => {
      const next = answer(args);
      if (snap && next && typeof next === "object" && "devices" in next) ipc.emit("snapshot", { ...snap, fleet: next as Fleet });
      return next;
    };
  }
  const ipc = installIpc({ snapshot: snap, answers: all });
  await act(async () => void render(<Settings initialView={view} />));
  return ipc;
}
const rows = () => within(screen.getByRole("list", { name: "Enrolled Macs" })).getAllByRole("listitem").map((r) => r.textContent);
const click = (name: string | RegExp) => act(async () => void fireEvent.click(screen.getByRole("button", { name })));

describe("Devices tab", () => {
  it("[MM24] lists every Mac with role, port, state and heartbeat, and says who routes", async () => {
    await open(managed());
    expect(rows()[0]).toMatch(/Mac Studio \(this Mac\).*Routing now · Primary · port 8888.*Heard \d+ s ago · proof never/);
    expect(rows()[1]).toMatch(/MacBook.*Ready · Fallback 1 · port 8889/);
    expect(screen.getByText(/Mac Studio is routing, confirmed by the server's browser\./)).toBeTruthy();
  });
  it("[MM25] a newer tray poll replaces the list, and no routing Mac is said plainly", async () => {
    const ipc = await open(managed());
    ipc.emit("snapshot", managed({ fleet: fleet({ activeDevice: null, devices: [device({ state: "monitor" }), { ...BOOK, state: "offline", lastHeartbeat: null }] }) }));
    expect(rows()[1]).toMatch(/Offline.*Heard never/);
    expect(screen.getByText(/No Mac is routing\. Chosen domains fail until one does\./)).toBeTruthy();
  });
  it("[MM45] losing the server clears the list instead of showing an old one", async () => {
    const ipc = await open(managed({ fleet: fleet() }));
    ipc.emit("snapshot", managed());
    expect(screen.queryByRole("list", { name: "Enrolled Macs" })).toBeNull();
    expect(screen.queryByText(/is routing/)).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("did not answer");
    ipc.emit("snapshot", managed({ fleet: fleet() }));
    expect(rows()).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("[MM46] an invite code stays on screen when the server is lost", async () => {
    const invite = { code: "stj1.abc", joinCommand: "x", name: "Mini", role: "fallback", port: 8889, expiresAt: new Date().toISOString() };
    const ipc = await open(managed({ fleet: fleet() }), { invite_device: () => invite });
    await click("+ Add Mac");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Mini" } });
    await click("Create Invite");
    ipc.emit("snapshot", managed({ statusUnreadable: true }));
    expect(screen.getByLabelText("Invite code").textContent).toBe("stj1.abc");
    // Another setup on this Mac, or another tab, does not drop it either.
    ipc.emit("snapshot", managed({ domainsScope: 2 }));
    ipc.emit("settings-view", "server");
    expect(screen.getByLabelText("Invite code").textContent).toBe("stj1.abc");
  });
  it("[MM58] on a shared server, domains count as verified only while the server proves a Mac is routing", async () => {
    const ipc = await open(managed({ fleet: fleet() }), {
      get_domains: () => ({ state: "ready", active: { revision: 3, domains: ["instagram.com"] }, pending: null }),
    }, "domains");
    const field = () => screen.getByLabelText("Add domain") as HTMLInputElement;
    await waitFor(() => expect(field().readOnly).toBe(false));
    ipc.emit("snapshot", managed({ fleet: fleet({ activeDevice: null, activeProven: false }) }));
    await waitFor(() => expect(field().readOnly).toBe(true));
  });
  it("[MM59] removing a domain keeps typed text; a finished add clears only what was added", async () => {
    let next: unknown = { state: "applied", active: { revision: 4, domains: ["a.com"] }, pending: null };
    const ipc = await open(managed({ fleet: fleet() }), {
      get_domains: () => ({ state: "ready", active: { revision: 3, domains: ["a.com", "b.com"] }, pending: null }),
      edit_domain: () => next,
    }, "domains");
    const field = () => screen.getByLabelText("Add domain") as HTMLInputElement;
    await waitFor(() => expect(field().readOnly).toBe(false));
    fireEvent.change(field(), { target: { value: "typed.com" } });
    await click(/Remove b\.com/);
    const confirm = screen.getAllByRole("button", { name: /^Remove/ }).at(-1)!;
    await act(async () => void fireEvent.click(confirm));
    expect(ipc.calls("edit_domain")).toHaveLength(1);
    expect(field().value).toBe("typed.com");
    next = { state: "applied", active: { revision: 5, domains: ["a.com", "typed.com"] }, pending: null };
    await act(async () => void fireEvent.submit(field().form!));
    const yes = screen.getAllByRole("button", { name: /^Add/ }).at(-1)!;
    await act(async () => void fireEvent.click(yes));
    expect(ipc.calls("edit_domain")).toHaveLength(2);
    expect(field().value).toBe("");
  });
  it("[MM26] Make Primary sends the shown scope and id and shows a pending order", async () => {
    const ipc = await open(managed(), { promote_device: () => fleet({ route: { state: "pending", ports: [8888] } }) });
    await click("Make Primary");
    expect(ipc.calls("promote_device")).toEqual([{ scope: 1, deviceId: BOOK.id }]);
    expect(screen.getByText(/The new order is not applied yet\./)).toBeTruthy();
  });
  it("[MM27] Revoke asks first; Escape cancels and returns focus; confirming sends it once", async () => {
    const ipc = await open(managed(), { revoke_device: () => fleet({ devices: [device({})] }) });
    expect(screen.queryByRole("button", { name: "Revoke Mac Studio" })).toBeNull();
    await click("Revoke MacBook");
    const group = screen.getByRole("group", { name: "Revoke MacBook?" });
    fireEvent.keyDown(group, { key: "Escape" });
    expect(ipc.calls("revoke_device")).toEqual([]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Revoke MacBook" }));
    await click("Revoke MacBook");
    await act(async () => void fireEvent.click(within(screen.getByRole("group", { name: "Revoke MacBook?" })).getByRole("button", { name: "Revoke" })));
    expect(ipc.calls("revoke_device")).toEqual([{ scope: 1, deviceId: BOOK.id }]);
    expect(rows()).toHaveLength(1);
  });
  it("[MM28] Add Mac makes an invite, shows the code and copies through the app", async () => {
    const invite = { code: "stj1.abc", joinCommand: "SOCIAL_TUNNEL_JOIN_CODE=stj1.abc social-tunnel join", name: "Mini", role: "fallback", port: 8889, expiresAt: new Date().toISOString() };
    const ipc = await open(managed(), { invite_device: () => invite });
    await click("+ Add Mac");
    const dialog = screen.getByRole("dialog", { name: "Add a Mac" });
    expect(document.activeElement).toBe(within(dialog).getByLabelText("Name"));
    await click("Create Invite");
    expect(ipc.calls("invite_device")).toEqual([]);
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: " Mini " } });
    await click("Create Invite");
    expect(ipc.calls("invite_device")).toEqual([{ scope: 1, name: "Mini", role: "fallback" }]);
    expect(screen.getByLabelText("Invite code").textContent).toBe("stj1.abc");
    await click("Copy Code");
    await click("Copy Command");
    expect(ipc.calls("copy_invite")).toEqual([{ command: false }, { command: true }]);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "+ Add Mac" }));
  });
  it("[MM29] a full server disables Add Mac, and every failure reads as plain words", async () => {
    await open(managed(), { get_devices: () => fleet({ freeSlots: 0 }), promote_device: () => Promise.reject({ code: "unauthorized" }) });
    expect(screen.getByRole("button", { name: "+ Add Mac" }).getAttribute("aria-disabled")).toBe("true");
    await click("Make Primary");
    expect(screen.getByRole("alert").textContent).toBe("The server does not accept this Mac. If it was revoked, quit the app, run `social-tunnel leave`, then join again.");
  });
  it("[MM30] a server without device management makes no call and says so", async () => {
    const ipc = await open(snapshot());
    expect(ipc.calls("get_devices")).toEqual([]);
    expect(screen.getByText("This server doesn't manage several Macs.")).toBeTruthy();
  });
  it("[MM31] the mode switch calls once and keeps the real mode when it fails", async () => {
    const ipc = await open(managed(), { set_mode: () => Promise.reject({ code: "unavailable" }) });
    await act(async () => void fireEvent.click(screen.getByRole("radio", { name: /Monitor only/ })));
    expect(ipc.calls("set_mode")).toEqual([{ mode: "monitor" }]);
    expect((screen.getByRole("radio", { name: /Active \/ Fallback/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("did not answer");
  });
});

describe("pending invites", () => {
  it("[MM40] Cancel Invite ends an unused invite", async () => {
    const pending = { id: "i-00000000000000cc", name: "Mini", role: "fallback" as const, slot: "home-b", expiresAt: new Date().toISOString() };
    const ipc = await open(managed(), { get_devices: () => fleet({ invites: [pending] }), revoke_device: () => fleet() });
    await click("Cancel Invite");
    expect(ipc.calls("revoke_device")).toEqual([{ scope: 1, deviceId: pending.id }]);
    expect(screen.queryByText(/Waiting for Mini/)).toBeNull();
  });
});

describe("joining and monitor mode", () => {
  it("[MM32] Set Up joins with the pasted code, cleans line breaks and clears the field", async () => {
    const ipc = await open(notSetUp(), { join_server: () => true }, "setup");
    const field = screen.getByLabelText(/Paste the invite code/) as HTMLInputElement;
    fireEvent.change(field, { target: { value: " stj1.ab cd " } });
    await click("Join");
    expect(ipc.calls("join_server")).toEqual([{ code: "stj1.abcd" }]);
    expect(field.value).toBe("");
    expect(screen.getByText("Joined. Every check passed.")).toBeTruthy();
  });
  it("[MM47] the join result stays visible when joining ends Set Up, good or bad", async () => {
    const ipc = await open(notSetUp(), { join_server: () => { ipc.emit("snapshot", managed()); return false; } }, "setup");
    fireEvent.change(screen.getByLabelText(/Paste the invite code/), { target: { value: "stj1.x" } });
    await click("Join");
    expect(screen.getByRole("tab", { name: "Status" })).toBeTruthy();
    expect(screen.getByText("Joined, but a check failed. See the Status tab.")).toBeTruthy();
  });
  it("[MM48] an idle tray does not open Set Up, and a failed route shows in the strip", async () => {
    const base = managed({ trayState: "idle" });
    const hop = (name: string, ok: boolean) => ({ hop: name, ok, detail: "x", fix: ok ? "" : "fix", skipped: false });
    const doctor = { ...base.doctor!, exit: 10, hops: [...base.doctor!.hops, hop("authority", true), hop("route", false)] };
    installIpc({ snapshot: { ...base, doctor } });
    await act(async () => void render(<Settings />));
    expect(screen.getByRole("tab", { name: "Status" })).toBeTruthy();
    expect(stopWords(doctor, false)).toEqual(["OK", "OK", "OK", "Failed"]);
  });
  it("[MM49] an active Mac that is down can still edit the list the server has proven", async () => {
    await open(managed({ trayState: "disconnected", fleet: fleet() }, { state: "reconnecting", exit: 10 }), {
      get_domains: () => ({ state: "ready", active: { revision: 3, domains: ["instagram.com"] }, pending: null }),
    }, "domains");
    await waitFor(() => screen.getByText("instagram.com"));
    expect((screen.getByLabelText("Add domain") as HTMLInputElement).readOnly).toBe(false);
  });
  it("[MM33] a refused code keeps the text and explains; a failed check after joining is not hidden", async () => {
    let answer: () => unknown = () => Promise.reject({ code: "host_key_mismatch" });
    await open(notSetUp(), { join_server: () => answer() }, "setup");
    const field = screen.getByLabelText(/Paste the invite code/) as HTMLInputElement;
    fireEvent.change(field, { target: { value: "stj1.x" } });
    await click("Join");
    expect(screen.getByRole("alert").textContent).toBe("The server's key is not the one in the code. Do not continue.");
    expect(field.value).toBe("stj1.x");
    answer = () => false;
    await click("Join");
    expect(screen.getByText("Joined, but a check failed. See the Status tab.")).toBeTruthy();
  });
  it("[MM77] a failure found after the join replaces the good result, in Set Up and in the header", async () => {
    const late = (failed: boolean, startedAt = Date.now() + 1000) => ({ ...doctor(failed ? { failAt: "egress", exit: 10 } : {}), startedAt });
    const ipc = await open(notSetUp(), { join_server: () => true }, "setup");
    fireEvent.change(screen.getByLabelText(/Paste the invite code/), { target: { value: "stj1.x" } });
    await click("Join");
    expect(screen.getByText("Joined. Every check passed.")).toBeTruthy();
    // An older check says nothing about the join.
    ipc.emit("snapshot", { ...notSetUp(), doctor: late(true, Date.now() - 60_000) });
    expect(screen.getByText("Joined. Every check passed.")).toBeTruthy();
    ipc.emit("snapshot", { ...notSetUp(), doctor: late(true) });
    expect(screen.getByText("Joined, but a check failed. See the Status tab.")).toBeTruthy();
    expect(screen.queryByText("Joined. Every check passed.")).toBeNull();
    ipc.emit("snapshot", managed({ doctor: late(true) }));
    expect(screen.getByText("Joined, but a check failed. See the Status tab.")).toBeTruthy();
    ipc.emit("snapshot", managed({ doctor: late(false) }));
    expect(screen.getByText("Joined. Every check passed.")).toBeTruthy();
  });
  it("[MM82] a join result ends with the setup it was about, with a new join, and with time", async () => {
    let answer: () => unknown = () => true;
    const ipc = await open(notSetUp(), { join_server: () => answer() }, "setup");
    const submit = async () => {
      fireEvent.change(screen.getByLabelText(/Paste the invite code/), { target: { value: "stj1.x" } });
      await click("Join");
    };
    await submit();
    answer = () => Promise.reject({ code: "invite_invalid" });
    await submit();
    expect(screen.queryByText(/^Joined/)).toBeNull();
    answer = () => true;
    await submit();
    ipc.emit("snapshot", managed({ doctor: null }));
    expect(screen.getByText("Joined. Every check passed.")).toBeTruthy();
    // Days later a failed check is not about the join.
    ipc.emit("snapshot", managed({ doctor: { ...doctor({ failAt: "egress", exit: 10 }), startedAt: Date.now() + 86_400_000 } }));
    expect(screen.queryByText(/^Joined/)).toBeNull();
  });
  it("[MM83] a leave ends the join result, also after a status that could not be read", async () => {
    const ipc = await open(notSetUp(), { join_server: () => true }, "setup");
    for (const between of [[], [unreadable()]]) {
      fireEvent.change(screen.getByLabelText(/Paste the invite code/), { target: { value: "stj1.x" } });
      await click("Join");
      ipc.emit("snapshot", managed({ doctor: null }));
      expect(screen.getByText("Joined. Every check passed.")).toBeTruthy();
      for (const snap of [...between, notSetUp()]) ipc.emit("snapshot", snap);
      ipc.emit("settings-view", "setup");
      expect(screen.queryByText(/^Joined/)).toBeNull();
    }
  });
  it("[MM78] a join that timed out shows its result only once the Mac turns out to be set up and was checked", async () => {
    const ipc = await open(notSetUp(), { join_server: () => Promise.reject({ code: "timed_out" }) }, "setup");
    fireEvent.change(screen.getByLabelText(/Paste the invite code/), { target: { value: "stj1.x" } });
    await click("Join");
    expect(screen.getByRole("alert").textContent).toContain("may or may not have worked");
    const failed = { ...doctor({ failAt: "egress", exit: 10 }), startedAt: Date.now() + 1000 };
    ipc.emit("snapshot", { ...notSetUp(), doctor: failed });
    expect(screen.queryByText(/^Joined/)).toBeNull();
    ipc.emit("snapshot", managed({ doctor: null }));
    expect(screen.queryByText(/^Joined/)).toBeNull();
    ipc.emit("snapshot", managed({ doctor: failed }));
    expect(screen.getByText("Joined, but a check failed. See the Status tab.")).toBeTruthy();
  });
  it("[MM34] a Mac in monitor mode can edit the list the server has proven", async () => {
    const ipc = await open(managed({ fleet: fleet() }, { state: "monitor", mode: "monitor" }), {
      get_domains: () => ({ state: "ready", active: { revision: 3, domains: ["instagram.com"] }, pending: null }),
      edit_domain: () => ({ state: "pending", active: null, pending: null }),
    }, "domains");
    await waitFor(() => screen.getByText("instagram.com"));
    fireEvent.change(screen.getByLabelText("Add domain"), { target: { value: "wipo.int" } });
    await click("Add");
    await act(async () => void fireEvent.click(within(screen.getByRole("group", { name: "Add wipo.int?" })).getByRole("button", { name: "Add" })));
    expect(ipc.calls("edit_domain")).toEqual([{ scope: 1, operation: "add", host: "wipo.int", expectedRevision: 3 }]);
  });
});

// What the CLI really prints; [MM68] in tests/devices.test.ts keeps the file true. The app checks these
// replies and passes them on, so each stand-in below does only what app/src-tauri/src/devices.rs does.
describe("real CLI replies", () => {
  const realFleet = (name: "list" | "list-invited" | "promote" | "revoke"): Fleet => {
    const { ok, command, action, ...view } = replies[name].body;
    expect([ok, command, action]).toEqual([true, "devices", name.split("-")[0]]);
    return view as Fleet;
  };
  const refused = (name: "revoke-unknown" | "join-used") => () => Promise.reject({ code: replies[name].body.error.code });
  it("[MM79] the list, a promotion and a revoke show what the server really answered", async () => {
    await open(managed(), { get_devices: () => realFleet("list"), promote_device: () => realFleet("promote"), revoke_device: () => realFleet("revoke") });
    expect(rows()[0]).toMatch(/Mac 1 \(this Mac\).*Primary · port 8888/);
    expect(rows()[1]).toMatch(/MacBook.*Fallback 1 · port 8889/);
    expect(screen.getByText(/No Mac is routing\./)).toBeTruthy();
    await click("Make Primary");
    expect(rows()[0]).toMatch(/MacBook.*Primary/);
    await click("Revoke MacBook");
    await act(async () => void fireEvent.click(within(screen.getByRole("group", { name: "Revoke MacBook?" })).getByRole("button", { name: "Revoke" })));
    expect(rows()).toHaveLength(1);
  });
  it("[MM80] an invite, its waiting line and a refused revoke read right", async () => {
    const { code, joinCommand, invite } = replies.invite.body;
    await open(managed(), { get_devices: () => realFleet("list-invited"), revoke_device: refused("revoke-unknown"),
      invite_device: () => ({ code, joinCommand, name: invite.name, role: invite.role, port: invite.port, expiresAt: invite.expiresAt }) });
    expect(screen.getByText(/Waiting for MacBook/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "+ Add Mac" }).getAttribute("aria-disabled")).toBe("true");
    await click("Cancel Invite");
    expect(screen.getByRole("alert").textContent).toBe("That Mac is no longer enrolled.");
  });
  it("[MM81] a join that worked, a used code and a saved mode read right", async () => {
    let answer: () => unknown = refused("join-used");
    await open(notSetUp(), { join_server: () => answer() }, "setup");
    fireEvent.change(screen.getByLabelText(/Paste the invite code/), { target: { value: "stj1.x" } });
    await click("Join");
    expect(screen.getByRole("alert").textContent).toBe("The server did not accept this code. It may be expired or already used.");
    expect(replies.join.body.joined).toBe(true);
    answer = () => replies.join.exit === 0;
    await click("Join");
    expect(screen.getByText("Joined. Every check passed.")).toBeTruthy();
    expect(replies.mode.body).toMatchObject({ ok: true, mode: "monitor" });
  });
});
