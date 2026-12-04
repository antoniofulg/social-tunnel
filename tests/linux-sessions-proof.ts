// Needs Linux and root, so it is not part of `bun test`. In a throwaway container, with no network:
//   docker run --rm --network none --cpus 2 -v "$PWD":/w:ro -w /w oven/bun:1.4.5 bun tests/linux-sessions-proof.ts
// Proves threat-model M5's last step: a removed Mac's processes end, and nobody else's do.
// Not proved here: real sshd sessions, and that the caller passes the attested sshd leaf.
import { endSessions, proc } from "../server/domain-linux-platform";

if (import.meta.main) {
  const cgroup = proc("self")?.cgroup;
  if (process.platform !== "linux" || process.getuid?.() !== 0 || !cgroup) throw new Error("run as root on Linux with cgroup v2");
  const start = (uid: number) => Bun.spawn(["setpriv", `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "sleep", "60"]);
  const account = (uid: number) => ({ user: `u${uid}`, uid, gid: uid });
  const [forward, editor, other] = [start(3001), start(3002), start(3003)];
  const alive = (p: Bun.Subprocess) => p.exitCode === null && p.signalCode === null;
  const settle = () => Bun.sleep(300);
  const check = (what: string, ok: boolean) => {
    console.log(`(${ok ? "pass" : "fail"}) [M5] ${what}`);
    if (!ok) process.exitCode = 1;
  };
  await settle();
  check("every account is running as its own user", [forward, editor, other].every((p, i) => proc(p.pid)?.uid === 3001 + i));
  endSessions(`${cgroup}/elsewhere`, [account(3001), account(3002)]);
  await settle();
  check("a process with the same user outside the sshd leaf is left alone", alive(forward) && alive(editor));
  endSessions(cgroup, [account(3001), account(3002)]);
  await settle();
  check("every session of the removed Mac is killed", forward.signalCode === "SIGKILL" && editor.signalCode === "SIGKILL");
  check("another Mac's session and root's process stay", alive(other));
  other.kill();
}
