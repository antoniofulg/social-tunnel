# research-tool proofs

**HEAD**: be0c7d0
**Shell**: /bin/sh
**Result**: 38 pass, 0 fail

| Proof | Result | Line |
| --- | --- | --- |
| C1: run doctor / (pass) [RT1] the egress hop passes on the first allowlist name that resolves and connec | pass | (pass) [RT1] the egress hop passes on the first allowlist name that resolves and connects, trying ww |
| C2: run doctor / (pass) [RT2] the egress hop fails within one timeout after at most 8 entries and says h | pass | (pass) [RT2] the egress hop fails within one timeout after at most 8 entries and says how many names |
| C3: run server / (pass) [RT3] the watchdog clears and starts a supervisor that failed with status 75 | pass | (pass) [RT3] the watchdog clears and starts a supervisor that failed with status 75 [366.18ms] |
| C4: run server / (pass) [RT4] the watchdog starts nothing for another exit status, a stopped ssh unit or | pass | (pass) [RT4] the watchdog starts nothing for another exit status, a stopped ssh unit or a running pr |
| C5: run server / (pass) [RT5] the watchdog starts nothing while the inhibit flag exists | pass | (pass) [RT5] the watchdog starts nothing while the inhibit flag exists [5.76ms] |
| C6: run server / (pass) [RT6] the watchdog waits 5, 15 then 60 minutes, stops at 6 starts a day and rese | pass | (pass) [RT6] the watchdog waits 5, 15 then 60 minutes, stops at 6 starts a day and resets after 60 m |
| C7: run server / (pass) [RT7] health exits non-zero with supervisor_failed and sends no heartbeat while  | pass | (pass) [RT7] health exits non-zero with supervisor_failed and sends no heartbeat while the superviso |
| C8: run server / (pass) [RT8] health treats an unreadable or other unit state as supervisor_state_unknow | pass | (pass) [RT8] health treats an unreadable or other unit state as supervisor_state_unknown and sends n |
| C9: run server / (pass) [RT9] health writes unchanged failure lines once, then at most once per hour | pass | (pass) [RT9] health writes unchanged failure lines once, then at most once per hour [1055.27ms] |
| C10: run server / (pass) [RT10] the consumer probe runs one fixed HEAD as itself and one as the configure | pass | (pass) [RT10] the consumer probe runs one fixed HEAD as itself and one as the configured user in its |
| C11: run server / (pass) [RT11] the consumer probe records ok, consumer_blocked or tunnel_down from the t | pass | (pass) [RT11] the consumer probe records ok, consumer_blocked or tunnel_down from the two probes [12 |
| C12: run server / (pass) [RT12] the consumer probe refuses root, numeric, option-like and malformed names | pass | (pass) [RT12] the consumer probe refuses root, numeric, option-like and malformed names with invalid |
| C13: run server / (pass) [RT13] devices status carries a valid consumer result with its age and omits any | pass | (pass) [RT13] devices status carries a valid consumer result with its age and omits anything else [1 |
| C14: run doctor / (pass) [RT14] doctor shows the consumer hop as ok, failed with the matching fix, or ski | pass | (pass) pairing and the CLI end to end > [RT14] doctor shows the consumer hop as ok, failed with the  |
| C15: run research / (pass) [RT15] page_text returns bounded text from offset, flagged untrusted | pass | (pass) [RT15] page_text returns bounded text from offset, flagged untrusted [9.06ms] |
| C16: run research / (pass) [RT16] every returned string is free of control, bidi and tag characters | pass | (pass) [RT16] every returned string is free of control, bidi and tag characters [8.63ms] |
| C17: run research / (pass) [RT17] page_text refuses malformed input without a request | pass | (pass) [RT17] page_text refuses malformed input without a request [1.78ms] |
| C18: run research / (pass) [RT18] page_text refuses every URL off the allowlist without a single request | pass | (pass) [RT18] page_text refuses every URL off the allowlist without a single request [1.02ms] |
| C19: run research / (pass) [RT19] the request filter fails every non-https, non-443, literal or off-list  | pass | (pass) [RT19] the request filter fails every non-https, non-443, literal or off-list request in page |
| C20: run research / (pass) [RT20] a failing request filter fails closed | pass | (pass) [RT20] a failing request filter fails closed [2.79ms] |
| C21: run research / (pass) [RT21] a page that did not come through a proxy port answers tunnel_down | pass | (pass) [RT21] a page that did not come through a proxy port answers tunnel_down [4.13ms] |
| C22: run research / (pass) [RT22] the research unit allows only loopback, holds no privilege and requires | pass | (pass) [RT22] the research unit allows only loopback, holds no privilege and requires the uid guard  |
| C23: run research / (pass) [RT23] Chrome is the policy-governed binary, sandboxed, with a profile deleted | pass | (pass) [RT23] Chrome is the policy-governed binary, sandboxed, with a profile deleted at start and s |
| C24: run research / (pass) [RT24] a refused or erroring proxy answers tunnel_down | pass | (pass) [RT24] a refused or erroring proxy answers tunnel_down [1.18ms] |
| C25: run research / (pass) [RT25] an unreadable allowlist answers tunnel_down and navigates nothing | pass | (pass) [RT25] an unreadable allowlist answers tunnel_down and navigates nothing [1.22ms] |
| C26: run research / (pass) [RT26] one navigation at a time, 10 seconds apart, 30 per hour, else rate_limi | pass | (pass) [RT26] one navigation at a time, 10 seconds apart, 30 per hour, else rate_limited with retry_ |
| C27: run research / (pass) [RT27] a slow page answers timeout and a call scrolls at most 5 times over at  | pass | (pass) [RT27] a slow page answers timeout and a call scrolls at most 5 times over at most 200000 cha |
| C28: run research / (pass) [RT28] a 403 or 429 document answers blocked_by_site with no page text | pass | (pass) [RT28] a 403 or 429 document answers blocked_by_site with no page text [125.04ms] |
| C29: run research / (pass) [RT29] the service offers three POST verbs and sends the browser no input or c | pass | (pass) [RT29] the service offers three POST verbs and sends the browser no input or caller script [6 |
| C30: run research / (pass) [RT30] the listener is loopback only and refuses browser-borne, non-POST, non- | pass | (pass) [RT30] the listener is loopback only and refuses browser-borne, non-POST, non-JSON and oversi |
| C31: run research / (pass) [RT31] a login wall answers login_required with no page text | pass | (pass) [RT31] a login wall answers login_required with no page text [17.95ms] |
| C32: run research / (pass) [RT32] logs hold host and outcome only and no response carries a cookie | pass | (pass) [RT32] logs hold host and outcome only and no response carries a cookie [5.87ms] |
| C33: run research / (pass) [RT33] the CLI prints one JSON object and maps each outcome to its exit code | pass | (pass) [RT33] the CLI prints one JSON object and maps each outcome to its exit code [3.73ms] |
| C34: run research / (pass) [RT34] status reports the tunnel and the remaining budget without navigating | pass | (pass) [RT34] status reports the tunnel and the remaining budget without navigating [4.81ms] |
| C35: run research / (pass) [RT35] ad_library_search builds its own URL and returns at most limit compact  | pass | (pass) [RT35] ad_library_search builds its own URL and returns at most limit compact rows [8.20ms] |
| C36: run research / (pass) [RT36] ad_library_search refuses bad input without a request | pass | (pass) [RT36] ad_library_search refuses bad input without a request [7.60ms] |
| C37: run research / (pass) [RT37] an unreadable result page answers extract_failed with no ads | pass | (pass) [RT37] an unreadable result page answers extract_failed with no ads [19.64ms] |
| C38: run research / (pass) [RT38] the stdio MCP server lists three tools and returns the service's result | pass | (pass) [RT38] the stdio MCP server lists three tools and returns the service's result [35.83ms] |

## Output

`Run doctor` - exit 0

```
bun test v1.4.5 (a7733435c)

tests/doctor.test.ts:
(pass) [RT1] the egress hop passes on the first allowlist name that resolves and connects, trying www. too, and names it [64.45ms]
(pass) [RT2] the egress hop fails within one timeout after at most 8 entries and says how many names it tried [323.74ms]

tests/devices.test.ts:
(pass) pairing and the CLI end to end > [RT14] doctor shows the consumer hop as ok, failed with the matching fix, or skipped when unknown, absent or stale [114.51ms]

 3 pass
 86 filtered out
 0 fail
 27 expect() calls
Ran 3 tests across 2 files. [737.00ms]
```

`Run server` - exit 0

```
(pass) [RT5] the watchdog starts nothing while the inhibit flag exists [5.76ms]
(pass) [RT6] the watchdog waits 5, 15 then 60 minutes, stops at 6 starts a day and resets after 60 minutes active [3051.32ms]
(pass) [RT7] health exits non-zero with supervisor_failed and sends no heartbeat while the supervisor is failed [342.67ms]
(pass) [RT7] health takes the supervisor state from the file its unit's root step wrote [614.89ms]
(pass) [RT8] health treats an unreadable or other unit state as supervisor_state_unknown and sends no heartbeat [2048.33ms]
(pass) [RT9] health writes unchanged failure lines once, then at most once per hour [1055.27ms]
(pass) [RT10] the consumer probe runs one fixed HEAD as itself and one as the configured user in its slice [391.75ms]
(pass) [RT11] the consumer probe records ok, consumer_blocked or tunnel_down from the two probes [1203.07ms]
(pass) [RT12] the consumer probe refuses root, numeric, option-like and malformed names with invalid_config [208.39ms]
(pass) [RT13] devices status carries a valid consumer result with its age and omits anything else [17.55ms]

 13 pass
 0 fail
 174 expect() calls
Ran 13 tests across 1 file. [13.19s]
```

`Run research` - exit 0

```
(pass) [RT30] the listener is loopback only and refuses browser-borne, non-POST, non-JSON and oversized requests [16.48ms]
(pass) [RT30] a reply counts only when the running service signed it [16.99ms]
(pass) [RT31] a login wall answers login_required with no page text [17.95ms]
(pass) [RT32] logs hold host and outcome only and no response carries a cookie [5.87ms]
(pass) [RT33] the CLI prints one JSON object and maps each outcome to its exit code [3.73ms]
(pass) [RT34] status reports the tunnel and the remaining budget without navigating [4.81ms]
(pass) [RT35] ad_library_search builds its own URL and returns at most limit compact rows [8.20ms]
(pass) [RT36] ad_library_search refuses bad input without a request [7.60ms]
(pass) [RT37] an unreadable result page answers extract_failed with no ads [19.64ms]
(pass) [RT38] the stdio MCP server lists three tools and returns the service's result [35.83ms]

 28 pass
 0 fail
 460 expect() calls
Ran 28 tests across 1 file. [4.25s]
```
