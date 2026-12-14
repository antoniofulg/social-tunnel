# research-tool verification

**Verdict**: PASS
**Profile**: standard
**Diff range**: 7179f0c..86564b4
**Round**: 3 - scoped (delta 1646908..86564b4: health state file, version bump; fix commit 1646908; Round 1 verified 7781977 and failed on C10, C19, C23)
**Verifier**: independent sub-agent (author != verifier)
**Quarantined tests**: none

`proofs.md` read at HEAD 86564b4: 38 pass, 0 fail, every row has a `Line`. Not rerun, except where a fault was injected. Round 2 re-judged C10, C16, C19, C20, C23 and C31 (touched by the fix) and re-injected the Round 1 survivors; other rows carried from 7781977 with research.test.ts line numbers refreshed. `bun run typecheck` exits 0. Approval receipt in `plan.md` read: relayed owner approval, scope and limits stated.

## Binding sources

No source is marked binding and the profile is not `ui`: nothing to compare.

## Checks

Test names are `[RTn]`, the proof id of check Cn. Line numbers are in `tests/research.test.ts` unless a path is given.

| Check | Test | Holds | Evidence |
| --- | --- | --- | --- |
| C1 | `tests/doctor.test.ts` RT1 | yes | `tests/doctor.test.ts:606` - `expect(ok.hop("egress").detail).toContain("www.fbcdn.net:443")` and `:607` `.not.toContain("instagram.com")` (a later name that also resolves is not named) |
| C2 | `tests/doctor.test.ts` RT2 | yes | `tests/doctor.test.ts:620` - `expect(none.hop("egress").detail).toContain("16 allowlist names")`; hung dials end under 2500 ms |
| C3 | `tests/reliability.test.ts` RT3 | yes | `tests/reliability.test.ts:48` - `expect(sys.calls()).toEqual([`reset-failed ${A}`, `start ${A}`])` |
| C4 | `tests/reliability.test.ts` RT4 (two tests) | yes | `tests/reliability.test.ts:61` - `expect([states, status, sys.calls()]).toEqual([states, status, []])` over 11 guard rows; reprovision process at `:69` |
| C5 | `tests/reliability.test.ts` RT5 | yes | `tests/reliability.test.ts:75` - `expect(sys.calls()).toEqual([])` with the inhibit flag |
| C6 | `tests/reliability.test.ts` RT6 | yes | `tests/reliability.test.ts:93` - `expect(started((now += 60 * MIN))).toBe(false)` (start 7); `:94` mode `toBe(0o600)` |
| C7 | `tests/reliability.test.ts` RT7 (two tests) | yes | `tests/reliability.test.ts:141` - `expect(down.err).toContain("supervisor_failed")` with `down.beats` 0 (direct branch); `:157` `expect(run("failed\n").err).toContain("supervisor_failed")` (state-file branch, `systemctl` answering nothing) |
| C8 | `tests/reliability.test.ts` RT8 | yes | `tests/reliability.test.ts:177` - `expect(out.err).toContain("supervisor_state_unknown")` for a failing `systemctl`; `activating`/`inactive` loop at `:171`; state-file branch `:158-160` (inactive, empty, absent) |
| C9 | `tests/reliability.test.ts` RT9 | yes | `tests/reliability.test.ts:191` - `toMatchObject({ code: 1, err: "" })` at 59 min; `:198` changed lines written at once |
| C10 | `tests/reliability.test.ts` RT10 | yes - closed by `1646908` (Round 1: no) | `tests/reliability.test.ts:240` - `expect(run.args.slice(run.args.indexOf("curl"))).toEqual(fixed)` (the whole 20-element list) and `:241` `expect(run.calls[0]).toBe(run.calls[2])` (own curl equals the consumer's) |
| C11 | `tests/reliability.test.ts` RT11 | yes | `tests/reliability.test.ts:247` - `expect(down.result).toEqual({ state: "unknown", reason: "tunnel_down" })`; `ok` at `:243` |
| C12 | `tests/reliability.test.ts` RT12 | yes | `tests/reliability.test.ts:258` - `expect([user, slice, run.result]).toEqual([user, slice, { state: "failed", reason: "invalid_config" }])` over 18 rows, `run.calls` empty |
| C13 | `tests/reliability.test.ts` RT13 | yes | `tests/reliability.test.ts:299` - `expect(status().value.consumer).toEqual({ state: "unknown", reason: "tunnel_down", ageSeconds: 30 })` through the registry; `:277` clamp 86400; `:314` owner; `:321` symlink |
| C14 | `tests/devices.test.ts` RT14 | yes | `tests/devices.test.ts:1167` - `expect(blocked.hop.fix).toContain("consumer sandbox's firewall")`; `:1163` age 901 skipped; `:1170` health.conf fix |
| C15 | RT15 | yes | `tests/research.test.ts:115` - `toMatchObject({ outcome: "ok", untrusted: true, ..., truncated: true, next_offset: 6000, ... })` and `:116` text equals the first 6000 characters |
| C16 | RT16 | yes | `tests/research.test.ts:132` - `expect(page.text).toBe("abc[31mdefghijk | x | l | m")` (U+2028, variation selectors, fillers, private use, format characters stripped); `:137` `forbidden.test(JSON.stringify(ads))` is false for every ad field |
| C17 | RT17 | yes | `tests/research.test.ts:145` - `expect([body, (await r.service.pageText(body as Json)).outcome]).toEqual([body, "invalid_input"])`; `:147` zero browser calls; `:148` 20000 accepted |
| C18 | RT18 | yes | `tests/research.test.ts:157` - `expect([url, (await r.service.pageText({ url })).outcome]).toEqual([url, "not_allowlisted"])` over 21 forms; `:159` zero calls |
| C19 | RT19 (two tests) | yes - closed by `1646908` (Round 1: no) | `tests/research.test.ts:191` - `expect(chrome.verdicts.map((v) => [v.url, v.allowed])).toEqual([...])` through `researchRuntime` (the production wiring: evil host false, `127.0.0.1:3000` false, listed host true) and `:173` the 14 bad and 5 good request forms in pages and workers; `:201` a tab ending off the list is `not_allowlisted` |
| C20 | RT20 | yes | `tests/research.test.ts:228` - `expect(reply).toEqual({ outcome: "internal" })` and `:229` the paused request has `allowed` false |
| C21 | RT21 | yes | `tests/research.test.ts:238` - `expect([remote, await r.service.pageText(...)]).toEqual([remote, { outcome: "tunnel_down" }])` for five origins |
| C22 | RT22 | yes | `tests/research.test.ts:265` - `expect(order.map((rule) => rules.indexOf(rule)).every(...)).toBe(true)` (exact nft rule text, in order); `:248` unit lines; `:272` bad uid and port refused |
| C23 | RT23 (two tests) | yes - closed by `1646908` (Round 1: no) | `tests/research.test.ts:219` - `expect(seen as string[] | null).toEqual([])` (profile emptied before launch, through `researchRuntime`) and `:222` `expect([killed, readdirSync(root)]).toEqual([true, []])` after `stop()`; launch flags at `:285` |
| C24 | RT24 | yes | `tests/research.test.ts:300` - `expect([navigateError, await r.service.pageText(...)]).toEqual([navigateError, { outcome: "tunnel_down" }])` for both errors |
| C25 | RT25 | yes | `tests/research.test.ts:324` - `toEqual([text, { outcome: "tunnel_down" }])` for 8 bad policies incl. a widened and a DIRECT PAC; `:327` zero navigations |
| C26 | RT26 | yes | `tests/research.test.ts:353` - `expect(over.outcome).toBe("rate_limited")` after 30 navigations; `:342` 9 s gives `{ outcome: "rate_limited", retry_after_s: 1 }`; `:355` 30 navigations |
| C27 | RT27 | yes | `tests/research.test.ts:364` - `expect(await slow.service.pageText(...)).toEqual({ outcome: "timeout" })`; `:373` 5 scrolls; `:377` text length 10000 at offset 190000 |
| C28 | RT28 (two tests) | yes | `tests/research.test.ts:385` - `toEqual([status, { outcome: "blocked_by_site" }])` for 403 and 429, text `SECRET-BODY` absent |
| C29 | RT29 | yes | `tests/research.test.ts:422` - 10 other paths give 404; `:431` every sent method is in `CDP_METHODS`; `:438` every script is one of `SCRIPTS` |
| C30 | RT30 | yes | `tests/research.test.ts:447` - `expect(listener.address).toBe("127.0.0.1")`; `:451` Origin and Sec-Fetch 403; `:454` foreign Host 403; `:466` 4097 bytes 413 |
| C31 | RT31 | yes | `tests/research.test.ts:480` - `toEqual([value.path, { outcome: "login_required" }])` for 5 walls; `:483` ads wall with no rows; `:485` `expect((await rows.service.adLibrarySearch(...)).outcome).toBe("ok")` rows beside a login box |
| C32 | RT32 | yes | `tests/research.test.ts:508` - `expect(/MARK/.test(entry)).toBe(false)` for all 7 log lines; `:510` exact line shape; the cookie half rests on RT29's script check (`:439`) because the fake's cookie header is never read by production |
| C33 | RT33 | yes | `tests/research.test.ts:533` - `expect([outcome, run.code, run.json]).toEqual([outcome, code, { outcome, retry_after_s: 3 }])` for all 10 outcomes; spawned CLI function, one-line stdout at `:528` |
| C34 | RT34 | yes | `tests/research.test.ts:562` - `toEqual({ outcome: "ok", tunnel: "up", budget_remaining: 27, retry_after_s: 4 })`; `:569` `sent.length` unchanged |
| C35 | RT35 | yes | `tests/research.test.ts:586` - `expect(Object.fromEntries(url.searchParams)).toEqual({ ..., q: query, ... })` with `&`, `#`, `/`, `?`; `:589` 3 ids of 5 |
| C36 | RT36 | yes | `tests/research.test.ts:609` - `toEqual([body, { outcome: "invalid_input" }])` over 17 bodies; `:611` zero calls |
| C37 | RT37 | yes | `tests/research.test.ts:622` - `toEqual([value, { outcome: "extract_failed" }])`; `:623` `"ads" in reply` is false |
| C38 | RT38 | yes | `tests/research.test.ts:660` - `tools.map((t) => t.name).sort()` equals the three names; `:670` refused call `isError` true with `{ outcome: "not_allowlisted" }` |

Level and sampling: C13, C14, C15, C30, C33 and C38 cross their boundary (registry plus parser, in-process SSH server, real HTTP listener, CLI function, stdio MCP). C33 calls `researchCli` in-process with a fake `fetch`; it does not spawn the binary, which the plan's Surface does not require. C3 to C9 and C10 to C12 run the real shell scripts against stubs: right level for logic, no real systemd (plan question 6, named). C22 reads file text and a stubbed `nft`: kernel enforcement is not proven locally (named in `checks.md`). C21 and C19 rest on a fake CDP: real Chrome's reported remote address and whether CDP `Fetch` sees WebSocket handshakes are not proven (see findings).

## Coverage

Recomputed from the code (`research-service.ts`, `research-core.ts`, `research-browser.ts`, the scripts), not copied from `checks.md`.

| Set (size) | Recomputed from | Member -> proof | Unproven |
| --- | --- | --- | --- |
| `page_text` outcomes (9) | `research-service.ts:50-68`, `research-core.ts:11` | ok C15, invalid_input C17, not_allowlisted C18, tunnel_down C24/C25, login_required C31, blocked_by_site C28, rate_limited C26, timeout C27, internal C20 (the ninth, absent from Surface) | - |
| `ad_library_search` outcomes (9) | `research-service.ts:70-97` | ok C35, invalid_input C36, tunnel_down C25, login_required C31, blocked_by_site C28, rate_limited C26, timeout C27, extract_failed C37, not_allowlisted at `:83` C35 (`narrow` rig) | - |
| `status` outcomes (3) | `research-service.ts:99-105` | ok C34, tunnel_down C34, invalid_input C34 | - |
| listener HTTP statuses (6) | `research-service.ts:118-139` | 200 C15, 403 C30, 404 C29, 405 C30, 413 C30, 415 C30 | - |
| CLI exit codes (7) | `research-core.ts:15` | all 10 outcomes table-driven C33 | - |
| MCP tools (3) | `research-mcp.ts:22-45` | C38 | - |
| refused URL forms (8) | AC 18 | C18 (21 forms) | - |
| filtered request classes (10) | AC 19 | C19, each in a page and a worker; the production wiring is proven through `researchRuntime` at `tests/research.test.ts:191` | - |
| rate bounds (5) | `research-core.ts:75-95` | C26 | - |
| watchdog guards (6) and waits (5) | `st-domains-watchdog:50-65` | C4, C5, C6 | - |
| refused probe names (8) | `st-domains-consumer-probe:27-30` | C12, 18 rows | - |
| consumer file rejects (6: link, size, owner, mode, shape, state/reason) | `consumer-result.ts:11-21` | C13 | - |
| `researchRuntime()` wiring (policy-bound filter, proxy ports, reset at start and stop, browser kill; `serve()` itself, with signal handlers and port bind, holds no filter or profile logic and is not run by a test) | `server/research.ts:57-80` | filter C19 (`tests/research.test.ts:191`), reset at start and stop and kill C23 (`:219`, `:222`) | - |
| door 2 layers (3) | plan | unit filter C22, uid guard C22, request filter C19 / proxy origin C21 (kernel enforcement is a named level gap, not provable locally) | - |

## Test policy rows

`checks.md` carries no `Test policy` section: nothing to judge. The repo's convention applies (hermetic, in-process, `bun test`); the tests follow it.

## Faults injected

Round 2 repeats the Round 1 survivors on 1646908 and adds three faults on the changed code. Injected in the real tree, restored with `git checkout -- <file>`; `git status --porcelain` matched the baseline and `git diff --stat` was empty after the run. The Round 1 faults on the other `Risk:` checks were repeated at 1646908.

| Check | Mutation | Location | Disposition |
| --- | --- | --- | --- |
| C12 | removed ` && $user != root` from the user pattern | `server/linux/st-domains-consumer-probe:27` | killed - RT12 red |
| C18 | `return isAllowed(host, routes)` -> `return true` | `server/research-core.ts:54` | killed - RT18 red |
| C22 | `tcp dport { $list } accept` -> `tcp dport 1-65535 accept` | `server/linux/st-research-guard:30` | killed - RT22 red |
| C26 | `perHour: 30` -> `31` | `server/research-core.ts:8` | killed - RT26 red |
| C30 | listen on `0.0.0.0` | `server/research-service.ts:146` | killed - RT30 red |
| C19 | `allowed: (url) => {...}` -> `allowed: () => true` in `researchRuntime` | `server/research.ts:74` | killed - RT19 (running service) red, 26 pass 1 fail |
| C23 | removed the start `resetProfile(o.root)` in `researchRuntime` | `server/research.ts:70` | killed - RT23 (running service) red |
| C23 | removed the `resetProfile` call in `stop` | `server/research.ts:79` | killed - RT23 (running service) red |
| C10 | removed `--proto '=https'` from the consumer's `curl` | `server/linux/st-domains-consumer-probe:50` | killed - RT10 red |
| C19 | removed the `if (!here) return { kind: "off_list" }` href check (new code) | `server/research-browser.ts:220` | killed - RT19 (running service) red |
| C4 | `pgrep -u 0 -f` -> `pgrep -f` (new code) | `server/linux/st-domains-watchdog:55` | killed - RT4 red (the stub requires `-u 0`) |
| C31 | ads login test `rows.length === 0` dropped (new code) | `server/research-service.ts:87` | killed - RT31 red |

## Findings

Round 1 findings 1 to 3 (C19, C23, C10) are closed by 1646908: each fault is now killed. Round 1 minors, re-judged:

- 4 (offset above 200000 refused): closed by reading. `server/research-service.ts:53` now accepts any non-negative integer, as AC 17 says. No test sends a huge offset; the result is an empty `text`, which is benign.
- 5 (WebSocket not intercepted by CDP `Fetch`, C19): still open, by reading, unverified. Stopped by the PAC and the network layers; confirm in the rollout trial.
- 6 (guard ports from `ST_PROXY_PORT`, service ports from the policy): still open, by reading. Fails closed as `tunnel_down`; the plan's assumptions name it.
- 7 (ads answered `login_required` beside rows): closed. `research-service.ts:87` and the test at `tests/research.test.ts:485`; the fault above is killed.

New, Minor, by reading:

- 8. `server/research.ts:~99`: `end` is `process.exit` until `serve` reassigns it, so a Chrome that exits during `researchRuntime` startup ends the process without a profile reset. The unit's memory file system is gone at stop, so no data survives. Untested.
- 9. `server/research-core.ts:70`: `clean` now strips variation selectors and every format character, so emoji sequences in page text lose their joiners. Intended for safety; text quality only.

Safety invariants: nothing found that weakens invariants 1 to 5. The new href check fails closed (`off_list`) and the new auto-attach failure closes the target.

## Round 3: health state file (1646908..86564b4)

Reviewed `server/linux/st-domains-health:45-53`, `social-tunnel-domains-health.service` and the new test `tests/reliability.test.ts:145-164`.

- Root step: `ExecStartPre=+/bin/sh -c '/usr/bin/systemctl is-active ... > /run/social-tunnel-domains-health/supervisor; exit 0'` is a fixed string, no variable or config input, full paths. `exit 0` means a failed `systemctl` leaves an empty or missing file, which the script reads as `supervisor_state_unknown` (fail closed, same as C8).
- Freshness: `RuntimeDirectory=` is removed when the oneshot stops, so the file is rewritten on every run; a stale answer cannot persist. No state-file read happens without `RUNTIME_DIRECTORY`, so a hand run falls back to `systemctl`.
- Ownership: the directory belongs to the dynamic user, so that user could forge the file. It is the health script's own result, so no boundary is crossed. Root writes into that directory before any code of that user runs in this oneshot, so a planted symlink needs an earlier process that no longer exists. By reading.
- Read: `head -c 32 | head -n 1`, then the same `case` on `active`, `failed`, anything else. C7 and C8 hold on both branches: `tests/reliability.test.ts:141,171` (direct, unchanged) and `:157-160` (file: failed, inactive, empty, absent). C9 is untouched (`:191`).
- Minor, new: the `! -L` guard is not tested. Fault B below (`-f $asked && ! -L $asked` -> `-e $asked`) survived. Benign here, since the dynamic user owns the directory and the file only feeds its own check. By reading and running.

## Faults injected (Round 3)

Mutated only `server/linux/st-domains-health`, restored with `git checkout -- server/linux/st-domains-health`; porcelain matched the baseline. Fault A in place 20:18:49 to 20:18:49, fault B 20:18:49 to 20:18:50.

| Check | Mutation | Location | Disposition |
| --- | --- | --- | --- |
| C8 | file branch reads `supervisor=active` instead of the file | `server/linux/st-domains-health:50` | killed - new RT7 red |
| C8 | symlink guard `-f $asked && ! -L $asked` -> `-e $asked` | `server/linux/st-domains-health:49` | accepted - benign, see the Minor above |

Round 2 fault rows above were run at 1646908; none of those files changed in 1646908..86564b4 (only the health script and unit, the test, README and version files).

## Gate

`taskpolicy -b nice -n 10 bun run typecheck` - run in Round 1 and Round 2, not rerun (no TypeScript changed in this delta). `proofs.md` at 86564b4: 38 pass, 0 fail. Fault runs: 12 injected and killed in Round 2, one more killed and one accepted in Round 3.
