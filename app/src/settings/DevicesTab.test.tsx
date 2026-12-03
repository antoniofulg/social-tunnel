import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { notSetUp, snapshot } from "../fixtures";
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
