import { useEffect, useRef, useState, type SubmitEvent } from "react";
import { copyInvite, inviteDevice } from "../ipc";
import type { DeviceRole, Invite } from "../types";
import { Button } from "./Button";
import { deviceErrorText } from "./device-errors";

// A native modal dialog: the page behind it takes no focus, and Escape always reaches it.
export function AddMac({ scope, onClose, onMade }: { scope: number; onClose: () => void; onMade: () => void }) {
  const [name, setName] = useState("");
  const [role, setRole] = useState<DeviceRole>("fallback");
  const [invite, setInvite] = useState<Invite | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const box = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!box.current?.open) box.current?.showModal();
    if (invite) heading.current?.focus();
    else box.current?.querySelector("input")?.focus();
  }, [invite]);

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    inviteDevice(scope, name.trim(), role)
      .then((made) => { setInvite(made); onMade(); }, (reason) => setError(deviceErrorText(reason)))
      .finally(() => setBusy(false));
  }

  function copy(command: boolean) {
    copyInvite(command).then(() => setCopied(command ? "Command copied." : "Code copied."), () => setCopied("Couldn't copy."));
  }

  return (
    <dialog ref={box} aria-labelledby="add-mac-title" onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }}
      className="m-auto max-h-full w-full max-w-[400px] overflow-y-auto rounded-box border-0 surface px-4 py-3.5 text-text shadow-[0_8px_30px_rgba(0,0,0,.35)] backdrop:bg-black/30" data-surface="solid">
        <h2 id="add-mac-title" ref={heading} tabIndex={-1} className="m-0 mb-2.5 text-[15px] font-semibold">{invite ? `Add ${invite.name}` : "Add a Mac"}</h2>
        {invite ? (
          <>
            <p className="m-0 text-xs text-text-2">
              On the other Mac, open Set Up and paste this code, or run the command in Terminal. It works once, until{" "}
              {new Date(invite.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.
            </p>
            <pre aria-label="Invite code" tabIndex={0}
              className="m-0 mt-2 max-h-24 overflow-y-auto rounded-box bg-well px-[9px] py-1.5 font-mono text-[11.5px] leading-[1.4] whitespace-pre-wrap break-all select-text">{invite.code}</pre>
            <p className="mt-2 mb-0 text-xs text-text-2">Anyone with this code can join until then. Send it only to yourself.</p>
            <p role="status" className="mt-1 mb-0 h-4 text-xs text-text-2">{copied}</p>
            <div className="mt-2 flex justify-end gap-2">
              <Button small onClick={() => copy(false)}>Copy Code</Button>
              <Button small onClick={() => copy(true)}>Copy Command</Button>
              <Button small onClick={onClose}>Done</Button>
            </div>
          </>
        ) : (
          <form onSubmit={submit} className="grid gap-2.5">
            <div className="grid gap-[5px]">
              <label htmlFor="device-name" className="font-medium">Name</label>
              <input id="device-name" value={name} maxLength={40} autoComplete="off" placeholder="MacBook Pro"
                onChange={(event) => { setName(event.target.value); setError(null); }}
                className="h-7 rounded-control border border-field-border bg-field px-2 text-text placeholder:text-text-3" />
            </div>
            <fieldset className="m-0 border-0 p-0">
              <legend className="mb-1 p-0 font-medium">Role</legend>
              {(["fallback", "primary"] as const).map((value) => (
                <label key={value} className="flex items-center gap-[7px] py-0.5">
                  <input type="radio" name="device-role" checked={role === value} onChange={() => setRole(value)} className="m-0 size-[15px] accent-accent" />
                  {value === "fallback" ? "Fallback: used when the others are off" : "Primary: used first"}
                </label>
              ))}
            </fieldset>
            {error && <p role="alert" className="m-0 text-xs text-down">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button small onClick={onClose}>Cancel</Button>
              <Button small type="submit" disabled={busy || !name.trim()}>{busy ? "Creating…" : "Create Invite"}</Button>
            </div>
          </form>
        )}
    </dialog>
  );
}
