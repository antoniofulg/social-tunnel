import { useState, type SubmitEvent } from "react";
import { joinServer } from "../ipc";
import { Button } from "./Button";
import { deviceErrorText } from "./device-errors";

/** Joins a server another Mac already uses. The keys are made by the CLI, on this Mac. */
export function JoinForm({ onJoined }: { onJoined: (checked: boolean) => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joined, setJoined] = useState<boolean | null>(null);

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    // A code copied from a message may carry line breaks.
    const text = code.replace(/\s+/g, "");
    if (busy || !text) return;
    setBusy(true);
    setError(null);
    joinServer(text)
      .then((checked) => { setCode(""); setJoined(checked); onJoined(checked); }, (reason) => setError(deviceErrorText(reason)))
      .finally(() => setBusy(false));
  }

  return (
    <form onSubmit={submit} className="mt-3.5 grid gap-[5px] rounded-box bg-tile px-3 py-2.5 shadow-[inset_0_0_0_.5px_var(--hairline)]">
      <h3 className="m-0 text-[13px] font-semibold">Join existing server</h3>
      <label htmlFor="join-code" className="text-xs text-text-2">Paste the invite code from a Mac that is already set up (Settings, Devices, Add Mac).</label>
      <div className="flex gap-2">
        <input id="join-code" value={code} onChange={(event) => { setCode(event.target.value); setError(null); }} readOnly={busy}
          autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={2400} placeholder="stj1.…"
          aria-invalid={error !== null || undefined} aria-describedby={error ? "join-error" : undefined}
          className="h-7 min-w-0 flex-1 rounded-control border border-field-border bg-field px-2 font-mono text-[11.5px] text-text placeholder:text-text-3 read-only:bg-well aria-invalid:border-down" />
        <Button type="submit" disabled={busy || !code.trim()}>{busy ? "Joining…" : "Join"}</Button>
      </div>
      {error && <p id="join-error" role="alert" className="m-0 text-xs text-down">{error}</p>}
      <p role="status" className="m-0 text-xs text-text-2">
        {busy ? "Creating keys on this Mac and checking every hop…"
          : joined === true ? "Joined. Every check passed."
          : joined === false ? "Joined, but a check failed. See the Status tab." : ""}
      </p>
    </form>
  );
}
