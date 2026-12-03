# Multi-Mac failover verification

Date: 2026-12-03. Code: `ff7a8c5` (PR #6) plus the fixes on `fix/v030-verification-findings`.

**Result: not ready to call done.** The code passes its automated tests and a fresh review. Nothing was tested on a real Linux server, because v0.3.0 is not released and there is no throwaway server.

## Starting point

Checked read-only on an installed v0.2.1 with one Mac (manifest version 1). Its tunnel answered 502 for every site tried until the program on the Mac was restarted. Five sites then answered, and a site off the list got 403. **The cause is not known, so it can come back.**

## Automated tests

| Suite | Result |
| --- | --- |
| Type check and main tests | Clean; 257 passed, 0 failed |
| Rust | 88 passed, 0 failed |
| Screens | 69 passed (before the fixes; no screen code changed) |
| Browser (WebKit) | 20 passed (before the fixes; no screen code changed) |
| Built app | 5 passed, with the fixes; only tests were added after that build |

## Real tests

| # | Test | Result |
| --- | --- | --- |
| 1-15 | Join, failover, sleep, modes, removal, binds, reboot, health check | Not tested: waiting for the release and a second Mac |
| 16-18 | Half-broken Mac, crash recovery, role epoch change | Not tested: the owner chose not to use a throwaway server |

## Bugs found and fixed

Each test failed before its fix and passes after it.

| Bug | Fix | Test |
| --- | --- | --- |
| After a shared outage a healthy Mac was kept out about 55 s | A dead session is ended, and its Mac may return at once, at most once in 5 minutes | MM9, MM61, MM63, MM64 |
| A new session inherited the silence of the old one | The 12 s wait starts over with a new session | MM62 |
| A stuck run looked healthy in `status` and `doctor`, and DNS and dial errors were lost | The run records since when its requests fail, the site and the error. `doctor` blames it only if it reaches that site itself | C6, C36 and C49 cases, MM66 |
| `leave` could delete the keys of a run that was starting | `leave` holds the run lock | MM52 |

Reviewed by fresh readers. The first versions failed review and were fixed. The last review passed up to `205ae98`; only tests were added after it.

## Tests added for code that had none

- The tunnel starts again when the app reconnects after exit 13: mm67.
- `doctor` skips the Mac list when a single Mac's tunnel is off: MM65.
- The app reads replies captured from the real CLI: MM68. The screen tests still use hand-written data.
- Losing the enrollment ends the Mac list: mm69 covers the decision, not the tray line that drops the list.

## Known gaps

Minor, not fixed:

- A `run` that loaded its files just before `leave` took the lock can lose them. By reading, it then refuses to start.
- A `run` started during `leave` says it is already running.
- `join` writes the domain file and the mode before its final step, and a second invite can delete keys that the server already accepted. That leaves an unused Mac on the server until it is revoked.
- The check after a join is not set when the join timed out, can reuse an older result, and its wiring in the app has no test. The join form does not show a later failure.
- `doctor` may blame the tunnel for up to 10 minutes after a site recovers, checks only the last failing site, and follows the wall clock.
- A silent Mac that reconnects more often than every 10 s is never ended. This was already so.
- A second shared outage within 5 minutes still holds a healthy Mac out for 60 s.

Not tested: a Mac that changes during a Chrome check (needs Chrome on Linux), ending a removed Mac's live sessions (M5), the home-network guard check (needs Location permission), eBPF guards, systemd units, `adopt-slots`, real Chrome failover, and clicking through the Mac app.

## Undo

Nothing was installed on the server or the Mac. To drop these fixes, close their pull request.
