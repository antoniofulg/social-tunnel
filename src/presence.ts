import { HEARTBEAT_MS, type DeviceMode } from "./device-protocol";
import type { DeviceClient } from "./domain-wire";
import type { Log } from "./log";

// Tells the VPS this Mac is up and in which mode, over the same pinned SSH identity as domain edits.
// Failures only age out this Mac's heartbeat; they never touch the tunnel.
export function startPresence(client: DeviceClient, mode: () => DeviceMode, log?: Log, intervalMs: number = HEARTBEAT_MS) {
  let stopped = false;
  let busy: Promise<void> | undefined;
  let again = false;
  let reported = "";
  let wait = intervalMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function beat() {
    const result = await client.device("heartbeat", { mode: mode() });
    const problem = result.ok ? "" : result.code;
    // A server without a device registry may be upgraded while this runs, so ask again, rarely.
    wait = problem === "unsupported" ? intervalMs * 20 : intervalMs;
    if (problem !== reported) {
      reported = problem;
      if (problem) log?.("the server did not accept this Mac's heartbeat", { reason: problem });
    }
  }
  function kick() {
    clearTimeout(timer);
    if (stopped) return;
    if (busy) { again = true; return; }
    again = false;
    busy = beat().catch(() => {}).finally(() => {
      busy = undefined;
      if (!stopped) timer = setTimeout(kick, again ? 0 : wait);
    });
  }
  kick();
  return {
    // Call after a mode change, so peers see it now and not at the next beat.
    kick,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await busy;
    },
  };
}
