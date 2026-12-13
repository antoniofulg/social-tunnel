# Research tool and tunnel reliability checks

Profile: standard
Risk: C12, C18, C19, C22, C26, C30 - a root command built from config, the allowlist, the request filter, the egress guard, the rate bound and the listener guard; a weak test there opens the tunnel or the server
Build: `taskpolicy -b nice -n 10 bun run typecheck`
Run doctor: `env -u CLAUDECODE taskpolicy -b nice -n 10 bun test tests/doctor.test.ts tests/devices.test.ts -t RT`
Run server: `env -u CLAUDECODE taskpolicy -b nice -n 10 bun test tests/reliability.test.ts`
Run research: `env -u CLAUDECODE taskpolicy -b nice -n 10 bun test tests/research.test.ts`
Plan: `.specs/features/research-tool/plan.md`

38 checks in 6 slices · 6 one-way doors · 6 open, of which 1 blocks and 3 block go-live

## Checks

### S1 - `doctor` egress tells the truth

**C1** ✓ - `egress` tries the first 8 allowlist entries, each as written and with `www.`, and passes naming the first name in list order that resolves and connects on 443 (DOC-01, AC 1)
Proof: run doctor | (pass) [RT1] the egress hop passes on the first allowlist name that resolves and connects, trying www. too, and names it

**C2** ✓ - With no reachable name `egress` fails within one connect timeout and its detail states the number of names tried (16 for 8 entries) (DOC-01, AC 2)
Proof: run doctor | (pass) [RT2] the egress hop fails within one timeout after at most 8 entries and says how many names it tried

### S2 - the supervisor recovers and a stuck one alerts

**C3** ✓ - Supervisor `failed` with exit status 75, SSH unit active, provisioning and recovery idle, no inhibit flag: the watchdog runs `reset-failed` then `start` on `social-tunnel-domains.service`, in that order (REL-01, AC 3)
Proof: run server | (pass) [RT3] the watchdog clears and starts a supervisor that failed with status 75

**C4** ✓ - Exit status other than 75, SSH unit not active, provisioning running, recovery running, or a `st-domains-reprovision` process: the watchdog calls no `reset-failed` and no `start` (REL-01, SEC-012, AC 4)
Proof: run server | (pass) [RT4] the watchdog starts nothing for another exit status, a stopped ssh unit or a running provision or recovery

**C5** ✓ - With the inhibit flag present the watchdog calls no `reset-failed` and no `start` (REL-01, AC 5)
Proof: run server | (pass) [RT5] the watchdog starts nothing while the inhibit flag exists

**C6** ✓ - Repeated failures are started after 5, 15, then 60 minutes; start 7 within 24 hours is refused; after 60 minutes active the wait is 5 again; the state file is mode 0600 (REL-01, AC 6)
Proof: run server | (pass) [RT6] the watchdog waits 5, 15 then 60 minutes, stops at 6 starts a day and resets after 60 minutes active

**C7** ✓ - Supervisor `failed` with an `ok` proxy probe: health exits 1, prints `supervisor_failed` and makes no heartbeat request (REL-01, SEC-010, AC 7)
Proof: run server | (pass) [RT7] health exits non-zero with supervisor_failed and sends no heartbeat while the supervisor is failed

**C8** ✓ - `systemctl` failing, or a state of `activating` or `inactive`: health exits 1, prints `supervisor_state_unknown` and makes no heartbeat request; state `active` sends the heartbeat (REL-01, SEC-010, AC 8)
Proof: run server | (pass) [RT8] health treats an unreadable or other unit state as supervisor_state_unknown and sends no heartbeat

**C9** ✓ - The same failure lines are written on run 1, not on a run 59 minutes later, again at 60 minutes, and at once when the lines change (REL-01, AC 9)
Proof: run server | (pass) [RT9] health writes unchanged failure lines once, then at most once per hour

### S3 - `doctor` proves the consumer's side

**C10** ✓ - The probe runs `systemd-run` with `--uid=<user>`, `--slice=<slice>`, `--wait`, `--collect` and the fixed `curl` argument list as separate arguments, under a 30-second limit, plus the same `curl` as itself (REL-02, SEC-011, AC 10)
Proof: run server | (pass) [RT10] the consumer probe runs one fixed HEAD as itself and one as the configured user in its slice

**C11** ✓ - Both succeed: `ok`. Only its own succeeds: `failed` / `consumer_blocked`. Its own fails: `unknown` / `tunnel_down` (REL-02, AC 11)
Proof: run server | (pass) [RT11] the consumer probe records ok, consumer_blocked or tunnel_down from the two probes

**C12** ✓ - User `root`, `0`, `1000`, `-x`, `a;b`, `../a`, empty, or a slice not ending in `.slice` or holding `/` or a space: no command runs and the record is `failed` / `invalid_config` (REL-02, SEC-011, AC 12)
Proof: run server | (pass) [RT12] the consumer probe refuses root, numeric, option-like and malformed names with invalid_config

**C13** ✓ - The status reply has `consumer` {`state`, `reason`, `ageSeconds`} for a valid root-owned file; it has no `consumer` key for a missing file, a symlink, a file over 512 bytes, a foreign owner, or an unknown state or reason; age is clamped to 0-86400 (REL-02, AC 13)
Proof: run server | (pass) [RT13] devices status carries a valid consumer result with its age and omits anything else

**C14** ✓ - `doctor` shows `consumer` `ok`; `failed` exit 10 with the sandbox-firewall fix for `consumer_blocked`; `failed` with the health-config fix for `invalid_config`; `skipped` for `unknown`, absent, or age 901 (REL-02, AC 14)
Proof: run doctor | (pass) [RT14] doctor shows the consumer hop as ok, failed with the matching fix, or skipped when unknown, absent or stale

### S4 - one command returns a page's text

**C15** - `page_text` returns `text` cut to `max_chars` from `offset` (default 6000), `truncated`, `next_offset` and `untrusted: true` (RES-01, AC 15)
Proof: run research | (pass) [RT15] page_text returns bounded text from offset, flagged untrusted

**C16** - C0/C1 control characters, bidi controls (U+202A-202E, U+2066-2069) and tag characters (U+E0000-E007F) are absent from `title`, `text` and every ad field (RES-01, SEC-007, AC 16)
Proof: run research | (pass) [RT16] every returned string is free of control, bidi and tag characters

**C17** - A non-object body, an unknown field, `max_chars` 0 or 20001, or `offset` -1 answers `invalid_input` with zero browser calls; `max_chars` 20000 is accepted (RES-01, SEC-006, AC 17)
Proof: run research | (pass) [RT17] page_text refuses malformed input without a request

**C18** - `http`, a port, userinfo, an IPv4 or IPv6 literal, `localhost`, a lookalike host and an off-list host each answer `not_allowlisted` with zero browser calls (RES-01, SEC-006, AC 18)
Proof: run research | (pass) [RT18] page_text refuses every URL off the allowlist without a single request

**C19** - Browser requests for `http:`, `ws:`, `wss:`, `ftp:`, `file:`, `chrome:`, `https` on port 8443, an IP literal, `localhost` and an off-list host are failed, in the page and in an attached worker target; a listed `https` host and `data:`, `blob:`, `about:` continue (RES-01, SEC-009, AC 19)
Proof: run research | (pass) [RT19] the request filter fails every non-https, non-443, literal or off-list request in pages and workers

**C20** - A filter that throws fails the paused request and the call answers `internal` with no `text` (RES-01, SEC-009, AC 20)
Proof: run research | (pass) [RT20] a failing request filter fails closed

**C21** - A main document whose remote address is not `127.0.0.1` on a proxy port answers `tunnel_down` with no `text` (RES-01, SEC-008, AC 21)
Proof: run research | (pass) [RT21] a page that did not come through a proxy port answers tunnel_down

**C22** - The research unit file sets `IPAddressDeny=any`, `IPAddressAllow=localhost`, `User=`, `NoNewPrivileges=yes`, an empty `CapabilityBoundingSet=` and requires the guard unit; the guard script emits an nft rule set that accepts the research uid's established connections, accepts its new loopback connections only to the configured proxy ports and rejects its other output, and refuses a non-numeric uid or port (RES-01, SEC-010, AC 22)
Proof: run research | (pass) [RT22] the research unit allows only loopback, holds no privilege and requires the uid guard

**C23** - The Chrome launch uses `/opt/google/chrome/chrome`, has no `--no-sandbox` and no `--proxy` flag, ignores stderr, caps the disk cache at 32 MB, and puts `--user-data-dir` under the profile mount, which the unit declares as a 256 MB memory file system; that directory is emptied at start and at stop (RES-01, SEC-004, AC 23)
Proof: run research | (pass) [RT23] Chrome is the policy-governed binary, sandboxed, with a profile deleted at start and stop

**C24** - `net::ERR_PROXY_CONNECTION_FAILED` and `net::ERR_TUNNEL_CONNECTION_FAILED` from the navigation answer `tunnel_down` (RES-01, SEC-008, AC 24)
Proof: run research | (pass) [RT24] a refused or erroring proxy answers tunnel_down

**C25** - A missing, unreadable or malformed policy file answers `tunnel_down` to `page_text`, `ad_library_search` and `status`, with zero navigations (RES-01, SEC-008, AC 25)
Proof: run research | (pass) [RT25] an unreadable allowlist answers tunnel_down and navigates nothing

**C26** - A call during a navigation, a call 9 s after the last start, and navigation 31 within 60 minutes answer `rate_limited` with `retry_after_s` above 0; navigation 30 succeeds; `invalid_input` and `not_allowlisted` calls do not reduce the budget (RES-01, SEC-003, AC 26)
Proof: run research | (pass) [RT26] one navigation at a time, 10 seconds apart, 30 per hour, else rate_limited with retry_after_s

**C27** - A navigation with no load event after 30 s is stopped and answers `timeout`; a call issues at most 5 scrolls; page text is cut at 200000 characters before `offset` applies (RES-01, AC 27)
Proof: run research | (pass) [RT27] a slow page answers timeout and a call scrolls at most 5 times over at most 200000 characters

**C28** - Main-document status 403 and 429 each answer `blocked_by_site` with no `text` (RES-01, AC 28)
Proof: run research | (pass) [RT28] a 403 or 429 document answers blocked_by_site with no page text

**C29** - Paths other than the three answer `404`; every CDP method the service sends is in a fixed list that holds no `Input.`, no `DOM.setFileInputFiles` and no method taking caller text as script (RES-01, SEC-002, AC 29)
Proof: run research | (pass) [RT29] the service offers three POST verbs and sends the browser no input or caller script

**C30** - The listener's bound address is `127.0.0.1`; `Origin`, `Sec-Fetch-Site`, and a foreign `Host` answer `403`; `GET` answers `405`; `text/plain` answers `415`; a 4097-byte body answers `413` (RES-01, SEC-001, AC 30)
Proof: run research | (pass) [RT30] the listener is loopback only and refuses browser-borne, non-POST, non-JSON and oversized requests

**C31** - A document that lands on a login path, or shows only a login form, answers `login_required` with no `text` (RES-01, AC 31)
Proof: run research | (pass) [RT31] a login wall answers login_required with no page text

**C32** - A log line has exactly time, tool, host, outcome and chars; a marker placed in the URL path, the query, a cookie and the page text appears in no log line, and the cookie marker appears in no response (RES-01, SEC-004, SEC-005, AC 32)
Proof: run research | (pass) [RT32] logs hold host and outcome only and no response carries a cookie

**C33** - `st-research ... --json` prints one JSON object and exits 0 `ok`, 1 `internal`, 2 `invalid_input`, 10 `tunnel_down`, 12 `not_allowlisted`, 15 `rate_limited`, 16 for `login_required`, `blocked_by_site`, `extract_failed` and `timeout` (RES-01, AC 33)
Proof: run research | (pass) [RT33] the CLI prints one JSON object and maps each outcome to its exit code

**C34** - `status` returns `tunnel: up`, `budget_remaining` (30 minus navigations in the last 60 minutes) and `retry_after_s`, with zero navigations; a refused proxy port gives `tunnel: down` and outcome `tunnel_down` (RES-01, AC 34)
Proof: run research | (pass) [RT34] status reports the tunnel and the remaining budget without navigating

### S5 - Ad Library search as rows

**C35** - The navigated URL has host `www.facebook.com`, path `/ads/library/`, and a `q` parameter that decodes to the exact query, including `&`, `#`, `/` and `?`; at most `limit` ads return, each with `id`, `page_name`, `started`, `platforms`, `text` (max 300) and `link_domain` (RES-02, AC 35)
Proof: run research | (pass) [RT35] ad_library_search builds its own URL and returns at most limit compact rows

**C36** - An empty query, 101 characters, country `br`, `BRA` or `B1`, and limit 0 or 31 answer `invalid_input` with zero browser calls (RES-02, SEC-006, AC 36)
Proof: run research | (pass) [RT36] ad_library_search refuses bad input without a request

**C37** - A result page that yields no rows answers `extract_failed` with no `ads` field (RES-02, AC 37)
Proof: run research | (pass) [RT37] an unreadable result page answers extract_failed with no ads

### S6 - the same tools over MCP

**C38** - `st-research mcp` lists exactly `page_text`, `ad_library_search` and `status`; a `page_text` call returns the same JSON as the service, and a refused call returns the same outcome flagged as an error (RES-03, AC 38)
Proof: run research | (pass) [RT38] the stdio MCP server lists three tools and returns the service's result

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| `page_text` outcomes (8) | `ok` C15 · `invalid_input` C17 · `not_allowlisted` C18 · `tunnel_down` C24 · `login_required` C31 · `blocked_by_site` C28 · `rate_limited` C26 · `timeout` C27 | - |
| `ad_library_search` outcomes (8) | `ok` C35 · `invalid_input` C36 · `tunnel_down` C25 · `login_required` C31 · `blocked_by_site` C28 · `rate_limited` C26 · `timeout` C27 · `extract_failed` C37 | - |
| `status` outcomes (2) | `ok` C34 · `tunnel_down` C34 | - |
| CLI `st-research` exit codes (7) | 0 C33 · 1 C33 · 2 C33 · 10 C33 · 12 C33 · 15 C33 · 16 C33, table-driven | - |
| research listener HTTP statuses (5) | 200 C15 · 403 C30 · 405 C30 · 413 C30 · 415 C30 | - |
| `st-research mcp` tools (3) | `page_text` C38 · `ad_library_search` C38 · `status` C38 | - |
| `consumer` states (4) | `ok` C11 · `failed` C11, C12 · `unknown` C11 · absent C13 | - |
| `doctor` hop `consumer` (3) | `ok` C14 · `failed` C14 · `skipped` C14 | - |
| health reasons, new (2) | `supervisor_failed` C7 · `supervisor_state_unknown` C8 | - |
| refused URL forms (8) | `http` C18 · port C18 · userinfo C18 · IPv4 literal C18 · IPv6 literal C18 · `localhost` C18 · lookalike host C18 · off-list host C18, table-driven | - |
| filtered browser requests (10) | `http:` C19 · `ws:` C19 · `wss:` C19 · `ftp:` C19 · `file:` C19 · `chrome:` C19 · port 8443 C19 · IP literal C19 · `localhost` C19 · off-list host C19, table-driven, each in a page and a worker | - |
| rate bounds (5 edges) | concurrent C26 · 9 s C26 · navigation 30 C26 · navigation 31 C26 · refused calls uncounted C26 | - |
| watchdog guards (6) | status not 75 C4 · SSH unit down C4 · provisioning running C4 · recovery running C4 · reprovision process C4 · inhibit flag C5 | - |
| watchdog waits (5) | 5 C6 · 15 C6 · 60 C6 · daily cap C6 · reset to 5 C6 | - |
| refused probe names (8) | `root` C12 · `0` C12 · `1000` C12 · `-x` C12 · `a;b` C12 · `../a` C12 · empty C12 · bad slice C12, table-driven | - |
| door 1: one service, thin clients (2 clients) | CLI C33 · stdio MCP C38 | - |
| door 2: egress confinement (3 layers) | unit filter C22 · uid guard C22 · request filter and proxy-origin check C19, C21 | - |
| door 3: own Chrome, no stored session (2) | binary, sandbox and unit user C23, C22 · profile deleted C23 | - |
| door 4: watchdog (1) | C3 | - |
| door 5: status reply field (1) | C13 | - |
| door 6: MCP SDK dependency (1) | C38 | - |
| SEC cases (12) | SEC-001 C30 · SEC-002 C29 · SEC-003 C26 · SEC-004 C23, C32 · SEC-005 C32 · SEC-006 C17, C18, C36 · SEC-007 C16 · SEC-008 C21, C24, C25 · SEC-009 C19, C20 · SEC-010 C7, C8, C22 · SEC-011 C10, C12 · SEC-012 C4 | - |

- Claims naming an outcome, interface or response shape: C13, C14, C15, C30, C33, C38 - each has a proof that crosses the boundary (in-process SSH server, HTTP listener, spawned CLI, stdio client)
- Level gaps no local proof reaches, owed at rollout on the server and carried as plan open questions 1, 5 and 6: a real Chrome loading the Ad Library through the tunnel and reporting the proxy as remote address (C21, C35); kernel enforcement of the unit filter and the nft guard (C22 reads file text and a stubbed `nft`); real systemd behaviour behind the stubbed `systemctl` (C3, C7, C8, C9)

## Swept

- validation: C12, C17, C18, C36
- failure modes: C20, C24, C25, C37
- idempotency: n/a - every tool is a read; a repeated call is a new read bounded by C26
- authorization: C30 for the listener; who reaches the port is the sandbox firewall, existing and outside this change
- concurrency: C26 - one navigation at a time
- data lifecycle: C23 - the profile is deleted at start and stop; the consumer result is one overwritten file
- dependency failure: C24, C28, C31
- state transitions: C6, C9
- observability: C32, C9
- deploy compatibility: C13 - the `consumer` field is optional, so old home clients and old servers interoperate
- performance budget: C27 - deadline, scroll and text caps; C26 bounds load
