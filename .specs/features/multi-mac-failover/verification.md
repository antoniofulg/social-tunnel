# Multi-Mac failover verification

Date: 2026-12-03. Code: PR #6, the fixes in PR #7, and the branch `fix/v030-remaining-gaps`.

**Result: the code passes its automated tests. It is not ready to call done.** The cause of the stuck run is still unknown. Nothing was tested on a real server or with two real Macs.

## Automated tests

| Suite | Passed | Failed |
| --- | --- | --- |
| Main | 268 | 0 |
| Rust | 91 | 0 |
| Screens | 76 | 0 |
| Browser (WebKit) | 20 | 0 |
| Built app | 5 | 0 |
| Linux container: end a removed Mac's sessions | 4 | 0 |

Both type checks are clean. The app was built without the optional `cpu-features` package, which is not compiled on this machine.

## The stuck run: not reproduced

An installed v0.2.1 answered 502 for every site until its program was restarted. Status said "connected" and `doctor` passed.

Tests in a separate process on a Mac with no tunnel:

| Simulated | Lookup used by the run | The Mac's normal lookup | Fits? |
| --- | --- | --- | --- |
| DNS servers cannot be reached | Fails in 1 ms | Works | Yes, but what blocked them is unknown |
| DNS settings cannot be read | Fails after 24 to 30 s | Works | No: too slow |
| No open files left | Fails in 1 ms | Not tested | No: status could not be saved either |
| 900 lookups, a third cancelled | 0 errors, no open files left behind | Not tested | No |

Why the first row matters: `run` asks the DNS servers directly, while `doctor` uses the Mac's normal lookup. `doctor` can therefore pass while `run` fails.

Not tested: network change, sleep and wake, VPN, DNS server change. They would have disturbed a laptop in daily use. The installed tunnel's logs were not available. **No fix was made, because there is no proven cause.** If it happens again, `status` and `doctor` now give the site and the error.

## Bugs fixed on this branch

| Bug | Fix | Test |
| --- | --- | --- |
| A failed last step of `join` left its domain file and mode | Both are put back | MM70 |
| A second invite could delete keys the server had accepted | Sent keys are recorded first; `leave` is the way out | MM71 |
| `run` used files read before it held the lock | It reads them again under the lock | MM72 |
| A `run` during `leave` said "already running" | It names the leave; the error code is the same | MM73 |
| No check after a join that timed out; the tunnel could stay stopped | Both are handled | mm74 |
| The check after a join could reuse an older result | It always runs a new check | mm75 |
| The app did not show a failure found after the join | The later check decides | MM77, MM78, MM82, MM83 |
| `doctor` tried only the last failing site | It tries up to 8 | C49 |
| `doctor` could blame the tunnel after a site recovered, and followed the wall clock | The run tries its failing sites every 30 s, on a steady clock | C6 cases |

The TypeScript tests failed before their fix. For the Rust tests, putting each old bug back made its test fail.

## Tests added

- The decisions after a join, and dropping the Mac list: mm74, mm75, mm76. The calls to them from the live app are not tested.
- Screens with captured CLI replies: MM79, MM80, MM81.
- Ending a removed Mac's sessions (M5): `tests/linux-sessions-proof.ts`, with stand-in processes and not real SSH sessions.

## Security review

Two fresh reviews found nothing of high severity. The first found two medium problems, now fixed: a removed site could still be dialled for up to 5 s by the run's own retry, and a join that never reached the server blocked the next invite. The second found no security hole and two screen bugs, also fixed. The last screen fix, one redundant check removed and one test added came after the second review.

## Known gaps

- A crash, or a full disk during the undo, between writing the mode and the config can leave the new mode. Nothing connects without a config, but a later `join` without `--mode` uses it. The crash case is older than this branch.
- A join cut short by unreleased v0.3.0 code has no record that its keys were sent. A second invite can still delete them.
- If a crashed join's process number is reused by a `run`, the message names a leave. The code is the same.
- A site the run cannot retry (traffic not open) can still be blamed for up to 10 minutes.
- By owner decision: a silent Mac that reconnects more often than every 10 s is never ended, and a second shared outage within 5 minutes holds a healthy Mac out for 60 s.

## Not tested

| Item | Reason |
| --- | --- |
| Tests 1 to 15: real join, failover, sleep, reboot | Need the release and a second Mac |
| Tests 16 to 18: half-broken Mac, crash recovery, role epoch | The owner chose no throwaway server |
| A Mac that changes during a Chrome check | Needs Linux with Google Chrome |
| Real SSH sessions ending (M5) | Needs a full Linux server |
| Home-network guard check | Needs Location permission |
| eBPF guards, systemd units, `adopt-slots`, real Chrome failover | Need a Linux server |
| Clicking through the Mac app | Not done |

## Undo

Nothing was installed on the server or the Mac. To drop this work, close its pull request.
