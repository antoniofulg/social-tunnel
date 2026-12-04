# Multi-Mac failover verification

Date: 2026-12-03, updated 2026-12-04. Code: PRs #6, #7 and #8 (v0.3.0), and the branch `feat/v031-test-fixes` (v0.3.1).

**Result: the real server works with one Mac, and failover from the first Mac to the second works. It is not ready to call done.** The cause of the stuck run is still unknown, and several two-Mac tests remain.

## Real server, one Mac

The server ran v0.3.0 in both rounds, with a version 1 setup and 12 domains. The Mac ran v0.3.0 on 3 Dec and v0.3.1 on 4 Dec.

| Test | 3 Dec | 4 Dec |
| --- | --- | --- |
| `status` and `doctor` | Passed | Passed |
| Instagram, Facebook, LinkedIn and Threads in the server's Chrome | Passed | Passed |
| TikTok in the server's Chrome | Short page, no title. Same before the upgrade | Short page, no title |
| A site off the list through the proxy | Refused with 403 | Refused with 403 |
| Add and remove a domain | Passed after `domains retry` | Passed after `domains retry` |
| Tunnel off: listed sites do not open | Passed, traffic not recorded | Passed, Chrome's network log recorded |
| App restart | 11 s | 26 s until the server's Chrome confirmed the route |
| Server services restart | 17 s | 15 s until the server's Chrome confirmed the route |
| App replaced by `install-local.sh` | Refused by macOS | Accepted; about 25 s offline |

The two restart columns may not measure the same end point.

Tunnel off, 4 Dec: for five listed pages, Chrome's log shows no listed site reached or looked up outside the proxy. `example.com` went direct, so the log does record direct traffic. It covers page loads by a throwaway Chrome only. A packet capture was tried first and is not counted: it did not show `example.com` either.

From 3 Dec 23:20 to 4 Dec 00:26 the supervisor did not restart on its own and no `cdp_timeout` was logged. The one failed health check came 6 s after the services restart test. This is too short to say the disconnections seen before the upgrade are gone.

Chrome also contacts `accounts.meta.com` from Instagram and Facebook pages. It was not on the list, so it went direct from the server's address. The owner chose to add `meta.com`; it now goes through the tunnel.

Server grown to two slots on 4 Dec with `adopt-slots`, at the owner's request: about 15 s offline. Afterwards `doctor` passed, four listed sites opened, Chrome's policy listed both ports, and an unrelated user could bind neither port. Two things were missing on that server: nothing recreated the `/run` directories at boot, and the agents' firewall allowed only the first port. Both were added. A reboot was not tested.

## Two real Macs, 4 Dec

A second Mac joined by invite in monitor mode, then switched to active. Both Macs share one home network. The first Mac ran v0.3.1. The second was told to use v0.3.0; its version was not checked from here.

| Test | Result |
| --- | --- |
| Join, and both Macs listed | Passed |
| First Mac's app closed: the second takes over | Passed, 9 s |
| `promote` the second Mac, then stop its tunnel: the first takes over | Passed, 22 s |
| Both Macs off | Passed: listed pages did not open, nothing went direct, `example.com` opened |
| A Mac comes back | Passed: the primary took the route back each time, within 2.5 min |
| `promote` the first Mac back | Passed, 16 s |
| Add and remove a domain on the first Mac | Passed: the second Mac saw each revision within seconds |
| Five listed pages while the second Mac routes | No listed site was reached directly. TikTok gave its usual short page |
| Sleep, a Mac that hangs, removing a Mac | Not tested |

**Bug found and fixed in v0.3.1.** When macOS ended the app without its Quit menu (`osascript` quit, Activity Monitor, logout), the app left its tunnel running as an orphan. That tunnel kept carrying traffic, so the first failover attempt on the second Mac failed, and a later app took the orphan for an outside run it must not stop. A Mac whose app starts at login hid the bug, because launchd ends what the app leaves. Reproduced on the first Mac by opening the app from Finder. The app now stops its tunnel on exit.

Fix checked on 4 Dec with the built v0.3.1 app: opened outside launchd, its run's parent was the app; 10 s after an `osascript` quit no run was left. Before the fix the same steps left the run with parent 1. The menu's Quit was not tested after the fix: the tray menu cannot be opened without a click.

Two attempts are not counted: in one the check read every port but the first as direct; in the other the second Mac's tunnel was the orphan above.

## Fixed in v0.3.1

| Problem | Cause | Fix |
| --- | --- | --- |
| macOS refused the replaced app (Launch Constraint Violation) | launchd kept the old app's identity | `install-local.sh` registers a loaded login start again |
| A finished domain edit looked stuck | By design `list` only reads; the app retries 4 times while its Domains tab is open | The rule is unchanged. `list` now names the edit and the command to run |
| The app left its tunnel running when macOS ended it without Quit | Only the Quit menu stopped the owned run | The app stops the owned run on its final exit event |
| Built app's signature incomplete | No signing identity was set, so the bundle was left without a full signature | The build signs it ad hoc; `codesign --verify --deep --strict` passes with no manual step |
| Flaky "equal-revision file substitution" test | Its proof lasts 6.5 s and the test timeout was 10 s; not the 4500 ms limit | The proof is renewed before the last step. Added delays that made it fail now pass |

## Automated tests

| Suite | Passed | Failed |
| --- | --- | --- |
| Main | 272 | 0 |
| Rust | 91 | 0 |
| Screens | 76 | 0 |
| Browser (WebKit) | 20 | 0 |
| Built app | 5 | 0 |
| Linux container: end a removed Mac's sessions | 4 | 0 |

Main and Rust were run again on 4 Dec at the release commit. Both type checks are clean. The app was built without the optional `cpu-features` package, which is not compiled on this machine.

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
| The rest of tests 1 to 15, such as sleep and a server reboot | Not run yet |
| Network, VPN or DNS change; hours of use | Would disturb a laptop in daily use, or need more time |
| Going back to an older version | Steps written, never practiced |
| Tests 16 to 18: half-broken Mac, crash recovery, role epoch | The owner chose no throwaway server |
| A Mac that changes during a Chrome check | Needs Linux with Google Chrome |
| Real SSH sessions ending (M5) | Needs a full Linux server |
| Home-network guard check | Needs Location permission |
| eBPF guards, systemd units, `adopt-slots`, real Chrome failover | Need a Linux server |
| Clicking through the Mac app | Not done |

## Undo

v0.3.0 is on the server and v0.3.1 on the Mac. Saved copies and steps are on each machine.
