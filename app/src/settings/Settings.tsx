import { useCallback, useEffect, useRef, useState } from "react";
import { getDevices, isView, runCheck } from "../ipc";
import { STOP_NAMES, stopWords, type Word } from "../route";
import { TABS, type Snapshot, type Tab, type View } from "../types";
import { AddMac } from "./AddMac";
import { DevicesTab } from "./DevicesTab";
import { DomainsTab } from "./DomainsTab";
import { GeneralTab } from "./GeneralTab";
import { RouteStrip } from "./RouteStrip";
import { ServerTab } from "./ServerTab";
import { SetUp } from "./SetUp";
import { StatusTab } from "./StatusTab";
import { Tabs, panelId, tabId } from "./Tabs";
import { useSnapshot } from "./useSnapshot";

/** `#server` and friends: a freshly built window learns its view from the URL. */
function viewFromHash(): View | null {
  const name = window.location.hash.slice(1);
  return isView(name) ? name : null;
}

/** The check after a join runs about 15 s after the tunnel is up; a much later one is about something else. */
const JOIN_RESULT_MS = 10 * 60_000;

/** The latest check after the join decides; until there is one, the join's own checks do. */
function joinResultText(joined: { checked: boolean | null; at: number } | null, snapshot: Snapshot | null): string {
  if (!joined) return "";
  const later = snapshot?.doctor && snapshot.doctor.startedAt >= joined.at ? snapshot.doctor.exit === 0 : null;
  const passed = joined.checked === null ? (snapshot?.status ? later : null) : (later ?? joined.checked);
  return passed === null ? "" : passed ? "Joined. Every check passed." : "Joined, but a check failed. See the Status tab.";
}

const allWords = (word: Word): Word[] => STOP_NAMES.map(() => word);

export function Settings({ initialView = null }: { initialView?: View | null }) {
  const [requested, setRequested] = useState<View | null>(() => initialView ?? viewFromHash());
  const [pending, setPending] = useState(false);
  // Joining ends the Set Up view before its result arrives, so the result is kept here.
  // `checked` is null for a join that timed out: whether it worked is not known yet.
  const [joined, setJoined] = useState<{ checked: boolean | null; at: number } | null>(null);

  // Kept above the tabs: a new invite code cannot be shown twice, so no tab change may drop it.
  const [adding, setAdding] = useState<number | null>(null);

  const wasAdding = useRef(false);
  // After the dialog is gone: while it is open, nothing behind it can take focus.
  useEffect(() => {
    if (wasAdding.current && adding === null) document.querySelector<HTMLElement>("#add-mac button")?.focus();
    wasAdding.current = adding !== null;
  }, [adding]);

  const wasSetUp = useRef(false);
  // A readable status ends the Set Up view (AC 69).
  const onSnapshot = useCallback(
    (next: Snapshot) => {
      setRequested((view) => (view === "setup" && next.status ? "status" : view));
      // The setup the result was about is gone (a leave), or the check is too late to be about the join.
      const left = wasSetUp.current && next.trayState === "notSetUp";
      setJoined((old) => old && (left || (next.doctor?.startedAt ?? 0) > old.at + JOIN_RESULT_MS) ? null : old);
      // A status that could not be read says nothing.
      if (next.status) wasSetUp.current = true;
      else if (next.trayState === "notSetUp") wasSetUp.current = false;
    },
    [],
  );
  const snapshot = useSnapshot(onSnapshot, setRequested);

  const view: View = requested ?? (snapshot?.trayState === "notSetUp" ? "setup" : "status");
  const busy = pending || snapshot?.checking === true;

  function onCheck() {
    if (busy) return;
    setPending(true);
    runCheck()
      .catch(() => undefined)
      .finally(() => setPending(false));
  }

  const joinResult = joinResultText(joined, snapshot);

  const surface = snapshot?.reduceTransparency ? "solid" : "glass";

  const words = snapshot === null || busy ? allWords("Checking…") : stopWords(snapshot.doctor, snapshot.statusUnreadable);
  const allOk = !busy && snapshot?.doctor != null && !snapshot.statusUnreadable && snapshot.doctor.hops.length > 0 && snapshot.doctor.exit === 0 && snapshot.doctor.hops.every((h) => h.ok || h.skipped);
  const tab: Tab = TABS.includes(view as Tab) ? (view as Tab) : "status";
  const setup = view === "setup";

  return (
    <div className={setup ? "surface h-screen overflow-y-auto overscroll-none px-[22px] py-4" : "surface flex h-screen flex-col"} data-surface={surface}>
      {setup ? <SetUp snapshot={snapshot} busy={busy} onCheck={onCheck} joinResult={joinResult} onJoinStart={() => setJoined(null)} onJoined={(checked) => setJoined({ checked, at: Date.now() })} /> : (
        <>
          <header className="border-b-[.5px] border-hairline px-[22px] pt-3 pb-3">
            <RouteStrip words={words} />
            {joinResult && <p role="status" className="m-0 mt-2.5 text-center text-xs font-medium">{joinResult}</p>}
            <p className="m-0 mt-2.5 h-4 text-center text-xs text-text-2">{allOk && "All checks OK."}</p>
          </header>
          <div className="flex justify-center px-[22px] py-3">
            <Tabs selected={tab} onSelect={(next) => { setJoined(null); setRequested(next); }} />
          </div>
        </>
      )}
      <main
        role="tabpanel"
        id={panelId(tab)}
        aria-labelledby={tabId(tab)}
        hidden={setup}
        className="min-h-0 flex-1 overflow-y-auto overscroll-none px-[22px] pb-[18px]"
      >
        {!setup && tab === "status" && <StatusTab snapshot={snapshot} busy={busy} onCheck={onCheck} />}
        {!setup && tab === "server" && <ServerTab snapshot={snapshot} />}
        <DomainsTab key={snapshot?.domainsScope ?? 0} snapshot={snapshot} visible={!setup && tab === "domains"} />
        {!setup && tab === "devices" && <DevicesTab key={`devices-${snapshot?.domainsScope ?? 0}`} snapshot={snapshot} onAdd={() => setAdding(snapshot?.domainsScope ?? 0)} />}
        {!setup && tab === "general" && <GeneralTab snapshot={snapshot} />}
      </main>
      {adding !== null && (
        <AddMac scope={adding} onMade={() => void getDevices(adding).catch(() => undefined)} onClose={() => setAdding(null)} />
      )}
    </div>
  );
}
