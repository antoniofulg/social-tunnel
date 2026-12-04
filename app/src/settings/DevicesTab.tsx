import { useEffect, useRef, useState } from "react";
import { getDevices, promoteDevice, revokeDevice, setMode } from "../ipc";
import type { Device, DeviceMode, Fleet, Snapshot } from "../types";
import type { Tone } from "../route";
import { Button } from "./Button";
import { deviceErrorText } from "./device-errors";
import { Stat } from "./Stat";

const TONE: Record<Device["state"], Tone> = { active: "ok", standby: "ok", monitor: "off", offline: "down" };
const STATE: Record<Device["state"], string> = { active: "Routing now", standby: "Ready", monitor: "Monitor only", offline: "Offline" };

// Never counts below zero: the server's clock may be ahead.
function ago(stamp: string | null, now: number): string {
  if (!stamp) return "never";
  const seconds = Math.max(0, Math.round((now - Date.parse(stamp)) / 1000));
  if (seconds < 90) return `${seconds} s ago`;
  return seconds < 5400 ? `${Math.round(seconds / 60)} min ago` : `${Math.round(seconds / 3600)} h ago`;
}

const MODES: readonly { value: DeviceMode; label: string; hint: string }[] = [
  { value: "active", label: "Active / Fallback", hint: "This Mac can carry the chosen domains." },
  { value: "monitor", label: "Monitor only", hint: "This Mac carries nothing. Use it away from home." },
];

function ModeSwitch({ mode, alone, disabled }: { mode: DeviceMode; alone: boolean; disabled: boolean }) {
  const [wanted, setWanted] = useState<DeviceMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shown = wanted ?? mode;

  function choose(next: DeviceMode) {
    if (wanted || next === mode) return;
    setWanted(next);
    setError(null);
    setMode(next)
      .catch((reason) => setError(deviceErrorText(reason)))
      .finally(() => setWanted(null));
  }

  return (
    <fieldset className="m-0 mb-3 border-0 p-0" aria-busy={wanted !== null}>
      <legend className="mb-1.5 p-0 text-[13px] font-semibold">This Mac</legend>
      <div className="grid gap-1.5">
        {MODES.map(({ value, label, hint }) => (
          <label key={value} className="flex items-start gap-[7px]">
            <input type="radio" name="device-mode" checked={shown === value} disabled={disabled} aria-disabled={wanted !== null || undefined}
              onChange={() => choose(value)} className="m-0 mt-0.5 size-[15px] accent-accent" />
            <span>
              {label}
              <span className="block text-xs text-text-2">{hint}{alone && value === "monitor" && " With no other Mac, the chosen sites fail."}</span>
            </span>
          </label>
        ))}
      </div>
      {error && <p role="alert" className="mt-1.5 mb-0 text-xs text-down">{error}</p>}
    </fieldset>
  );
}

export function DevicesTab({ snapshot, onAdd }: { snapshot: Snapshot | null; onAdd: () => void }) {
  const scope = snapshot?.domainsScope ?? 0;
  const managed = snapshot?.status?.managedDomains !== undefined && snapshot.status.managedDomains.state !== "setup_required";
  const usable = snapshot !== null && !snapshot.statusUnreadable && scope > 0 && managed;
  const [readError, setReadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const had = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const confirm = useRef<HTMLDivElement>(null);
  const live = useRef(true);
  const opener = useRef<HTMLButtonElement | null>(null);

  // The list shown is always the tray's: it is updated before a call here returns, and drops older answers.
  function act(call: Promise<Fleet>, report = setError) {
    setWorking(true);
    setError(null);
    call
      .then(() => { if (live.current) setReadError(null); }, (reason) => { if (live.current) report(deviceErrorText(reason)); })
      .finally(() => { if (live.current) setWorking(false); });
  }

  const reread = () => act(getDevices(scope), setReadError);

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useEffect(() => {
    if (usable) reread();
  }, [usable, scope]);
  useEffect(() => {
    if (snapshot?.fleet) setReadError(null);
    // The tray lost the server.
    else if (had.current) setReadError(deviceErrorText(null));
    had.current = snapshot?.fleet !== undefined;
  }, [snapshot?.fleet]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (revoking) confirm.current?.querySelector("button")?.focus();
  }, [revoking]);

  const fleet = usable ? snapshot.fleet ?? null : null;
  const routing = fleet?.devices.find((d) => d.id === fleet.activeDevice);
  const target = fleet?.devices.find((d) => d.id === revoking);
  const mode = snapshot?.status?.mode;

  function cancelRevoke() {
    setRevoking(null);
    opener.current?.focus();
  }

  return (
    <div className="pt-1">
      {mode && <ModeSwitch mode={mode} alone={(fleet?.devices.length ?? 1) < 2} disabled={snapshot?.statusUnreadable === true} />}
      <h2 ref={title} tabIndex={-1} className="m-0 mb-1.5 text-[13px] font-semibold">Macs</h2>
      {!usable && snapshot !== null && (
        <p className="m-0 text-text-2">{snapshot.statusUnreadable ? "The Mac list is unavailable." : "This server doesn't manage several Macs."}</p>
      )}
      {fleet && (
        <>
          <p role="status" className="m-0 mb-2 text-xs text-text-2">
            {routing ? `${routing.name} is routing${fleet.activeProven ? ", confirmed by the server's browser" : ""}.` : "No Mac is routing. Chosen domains fail until one does."}
            {fleet.route.state === "pending" && " The new order is not applied yet."}
          </p>
          <ul aria-label="Enrolled Macs" className="m-0 mb-3 list-none rounded-box bg-tile p-0 shadow-[inset_0_0_0_.5px_var(--hairline)]">
            {fleet.devices.map((device) => (
              <li key={device.id} className="flex items-start gap-2 border-t-[.5px] border-hairline px-[11px] py-2 first:border-t-0">
                <span className="mt-0.5"><Stat tone={TONE[device.state]} /></span>
                <div className="min-w-0 flex-1">
                  <p className="m-0 break-words">{device.name}{device.self && <span className="text-text-2"> (this Mac)</span>}</p>
                  <p className="m-0 text-xs text-text-2">
                    {STATE[device.state]} · {device.role === "primary" ? "Primary" : `Fallback ${device.priority - 1}`} · port {device.port}
                  </p>
                  <p className="m-0 text-xs text-text-2">Heard {ago(device.lastHeartbeat, now)} · proof {ago(device.lastProof, now)}</p>
                </div>
                <div className="flex shrink-0 gap-1.5">
                  {device.role !== "primary" && (
                    <Button small disabled={working} onClick={() => { title.current?.focus(); act(promoteDevice(scope, device.id)); }}>Make Primary</Button>
                  )}
                  {!device.self && (
                    <button type="button" aria-label={`Revoke ${device.name}`} disabled={working}
                      onClick={(event) => { opener.current = event.currentTarget; setRevoking(device.id); }}
                      className="inline-flex h-6 items-center rounded-control border-[.5px] border-btn-border bg-btn px-[9px] text-xs text-down hover:bg-btn-hover disabled:border-transparent disabled:bg-hover disabled:text-text-3">
                      Revoke
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {target && (
            <div ref={confirm} role="group" aria-labelledby="revoke-title" onKeyDown={(event) => {
              if (event.key === "Escape") { event.stopPropagation(); cancelRevoke(); }
            }} className="mb-3 rounded-box bg-warn-bg px-3 py-2.5">
              <p id="revoke-title" className="m-0 break-words font-semibold">Revoke {target.name}?</p>
              <p className="mt-1 mb-0 text-xs text-text-2">The server deletes its keys and closes its connections now. Invites it made stop working. To come back, it needs a new one.</p>
              <div className="mt-2 flex justify-end gap-2">
                <Button small onClick={cancelRevoke}>Cancel</Button>
                <Button small onClick={() => { setRevoking(null); title.current?.focus(); act(revokeDevice(scope, target.id)); }}>Revoke</Button>
              </div>
            </div>
          )}
          {fleet.invites.length > 0 && (
            <ul aria-label="Pending invites" className="m-0 mb-3 list-none p-0 text-xs text-text-2">
              {fleet.invites.map((invite) => (
                <li key={invite.id} className="flex items-center justify-between gap-2 py-0.5">
                  <span>Waiting for {invite.name} until {new Date(invite.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.</span>
                  <Button small disabled={working} onClick={() => act(revokeDevice(scope, invite.id))}>Cancel Invite</Button>
                </li>
              ))}
            </ul>
          )}
          <div id="add-mac" className="flex items-center justify-end gap-2">
            {fleet.freeSlots === 0 && <span className="text-xs text-text-2">Every server slot is taken.</span>}
            <Button disabled={fleet.freeSlots === 0} onClick={onAdd}>+ Add Mac</Button>
          </div>
        </>
      )}
      {usable && !fleet && !readError && !error && <p role="status" className="m-0 text-text-2">Checking the Macs…</p>}
      {(error ?? readError) && (
        <div className="mt-2 flex items-center justify-between gap-2">
          <p role="alert" className="m-0 text-xs text-down">{error ?? readError}</p>
          <Button small disabled={!usable || working} onClick={reread}>Refresh</Button>
        </div>
      )}
    </div>
  );
}
