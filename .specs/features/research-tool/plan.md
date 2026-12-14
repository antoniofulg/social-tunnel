# Research tool and tunnel reliability

See [Approval](#approval) for what the owner authorized and its limits.

## Problem

Agents on the server read social sites only by driving their own Chrome, which costs many tokens per page (open, read, scroll). Their built-in fetch tools run outside the server and do not use the tunnel. Through the tunnel, plain `curl` gets `403` from `facebook.com/ads/library` while real Chrome loads it (about 760 results for one keyword search), and Instagram profiles show a login wall. So a market-research agent has no cheap way to read the Meta Ad Library, Instagram or TikTok.

Two faults also made the tunnel useless without anyone knowing:

- `social-tunnel-domains.service` stayed `failed` from 2026-12-10 23:28 to 2026-12-13 19:08 after three exits with `forward_receipt_unproven` (status 75) hit the start limit. Nothing restarted it and nobody was told. The health timer logged `proxy_rejected_connect` every minute (about 3,900 lines).
- The agent sandbox's firewall did not allow the tunnel ports, so a healthy tunnel was unreachable by its only consumer. `doctor` reported every hop OK except `egress`, which probes the bare first allowlist entry (`cdninstagram.com`, no DNS record) and so fails on a healthy Mac.

When this ships, an agent gets a compact JSON answer from one command, the supervisor comes back on its own, a stuck supervisor raises the existing alert, and `doctor` tells the truth about the home side and the consumer side.

## Flow

This reuses the tunnel, the home proxy's allowlist and the server's mandatory Chrome policy unchanged: the research service is one more consumer of `127.0.0.1:<proxy port>`, never a second route.

```mermaid
flowchart TD
    AG[agent in sandbox] --> FE["st-research CLI or stdio MCP (door 1)"]
    FE -->|"loopback HTTP, one port"| SVC["research service (door 1, 2)"]
    SVC -->|"host check: src/host.ts (exists)"| CH["research Chrome, own user, profile wiped each start (door 3)"]
    GD["uid loopback guard, nft (door 2)"] -.->|"only the proxy ports"| CH
    CH -->|"mandatory PAC (exists)"| PX["127.0.0.1:proxy port (exists)"]
    PX --> HOME["home proxy allowlist (exists)"]
    SVC --> OUT["compact JSON, marked untrusted (door 1)"]
    WD["watchdog timer (door 4)"] -->|reset-failed, start| SUP["social-tunnel-domains.service (exists)"]
    HL["st-domains-health (exists)"] -->|"reads unit state"| SUP
    CP["consumer probe timer (door 5)"] -->|"result file"| AUTH["supervisor authority (exists)"]
    AUTH -->|"devices-v1 status (exists)"| DOC["src/doctor.ts (exists)"]
```

## Impact

| Front | What changes |
| --- | --- |
| domain | new term: `research service` - a server-side process that reads allowlisted pages with its own Chrome and returns text; lives in `server/` |
| domain | existing term: `MCP server` in README and the threat model meant a home-side `status`/`doctor`/`restart` tool; this plan adds a server-side research tool and leaves the home-side one unbuilt |
| domain | existing term: `egress` hop meant "first allowlist entry connects"; now means "one allowlist name connects". The tray and `doctor --json` readers branch on `ok`/`failed` only |
| stored data | nothing to migrate; new files live under `/run` (consumer result, watchdog state) and in the research unit's private memory file system mounted at `/var/lib/st-research` (browser profile), plus the health unit's small state file |
| server package | a fourth binary (`st-research`), three new scripts (watchdog, consumer probe, research guard) and their units; the health unit gains `StateDirectory=` and the health script two checks; `st-domains-reprovision` is unchanged |
| safety invariants | all five kept. New server listener is on server loopback; invariant 2 (no listener at home) is untouched |

## Relations

`None - no stored-data shape change`

## Surface

| Interface | In | Out | Outcomes |
| --- | --- | --- | --- |
| tool `page_text` | `url`, `max_chars` (1-20000, default 6000), `offset` (0 or more) | `url` · `title` · `text` · `truncated` · `next_offset` · `untrusted: true` | `ok`, `invalid_input`, `not_allowlisted`, `tunnel_down`, `login_required`, `blocked_by_site`, `rate_limited`, `timeout` |
| tool `ad_library_search` | `query` (max 100 chars), `country` (ISO alpha-2), `limit` (1-30, default 10), `active_only` (default true) | `total_estimate` · `ads[]` of `id`, `page_name`, `started`, `platforms`, `text` (max 300 chars), `link_domain` · `truncated` · `untrusted: true` | `ok`, `invalid_input`, `tunnel_down`, `login_required`, `blocked_by_site`, `rate_limited`, `timeout`, `extract_failed` |
| tool `status` | none | `tunnel` (`up` or `down`) · `budget_remaining` · `retry_after_s` | `ok`, `tunnel_down` |
| CLI `st-research page-text \| ads \| status --json` | the tool inputs as flags | one JSON object on stdout | exit `0` ok, `1` internal, `2` invalid input, `10` tunnel down, `12` not allowlisted, `15` rate limited, `16` site refused (`login_required`, `blocked_by_site`, `extract_failed`, `timeout`) |
| CLI `st-research mcp` | MCP over stdio | the three tools | same outcomes as the tools |
| `devices-v1 status` reply | none | new optional field `consumer`: `state`, `reason`, `ageSeconds` | `ok`, `failed` (`consumer_blocked`, `invalid_config`), `unknown` (`tunnel_down`), absent |
| `doctor` hop `consumer` | none | one hop line | `ok`, `failed` (exit 10), `skipped` |
| research listener HTTP | `POST` JSON, at most 4096 bytes | tool JSON | `200`, `403`, `405`, `413`, `415` |
| `st-domains-health` reason | none | one reason word | new: `supervisor_failed`, `supervisor_state_unknown` |

## Landing

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| 1. One service, thin front ends | `st-research serve` listens on `127.0.0.1:<researchPort>`; `st-research ads`, `page-text`, `status` and `st-research mcp` (stdio) are clients of it | An HTTP MCP URL as the only door: the agentes.chat custom connector is called from the agentes server, not the sandbox, so it cannot reach server loopback unless that server is self-hosted with loopback opened |
| 2. Egress confinement | three layers. Unit: `IPAddressDeny=any`, `IPAddressAllow=localhost`. Kernel: an nft table `inet st_research` that lets the research uid open loopback connections only to the configured proxy ports (replies on established connections pass). Service: fails every browser request that is not `https`, port 443, a DNS name and `isAllowed`, and discards a page whose document did not arrive through a proxy port | A fetch-and-check HTTP client: `curl` gets `403` from the Ad Library. Trusting the PAC alone: its non-chosen hosts go `DIRECT`, which would make the tool an open browser |
| 3. Own Chrome, no stored session | new unprivileged user; the policy-governed binary `/opt/google/chrome/chrome` with its sandbox on; headless, private CDP pipe, no debug port; profile on a private memory file system capped at 256 MB, deleted at every start and stop (revised after criteria review: a persistent profile would store cookies) | Reusing the supervisor's proof Chrome: research load and page content would share the process that proves the route. Driving the agents' Chrome: third-party runner, must not be patched. Meta Ad Library API: returns non-EU ads only when political or social-issue, so Brazilian commercial ads are missing |
| 4. Watchdog outside the supervisor | `social-tunnel-domains-watchdog.timer` runs a root oneshot: `systemctl reset-failed` then `start`, with waits of 5, 15 and 60 minutes | `Restart=always` with no start limit: an unprovable forward would restart every 65 seconds forever. Extending `-recover`: it is gated on the SSH unit being failed, which it is not in this case |
| 5. Consumer result travels in the status reply | optional `consumer` object in the `devices-v1 status` reply; old clients ignore it | A new SSH command for the tunnel user: widens the narrow server access of invariant 4 |
| 6. New dependency | official MCP TypeScript SDK, pinned exactly, used only by `st-research mcp` | Hand-written JSON-RPC: the 2026-07-28 spec removed sessions and the GET stream; tracking that by hand is drift |
| 7. A 403 check page gets one reload (added while building, 2026-12-13) | when the main document answers 403 the service waits up to 12 s, inside the 30 s deadline, for the page to replace itself, and judges the document it reloads into; that document must also come through a proxy port; a 429 is refused at once | Sending a regular browser name or other disguise: tried once in the trial, not needed, removed. Refusing every 403 at once: the Ad Library's first answer is always that check page, so the tool would never work |
| 8. Signed replies (added after the security review, 2026-12-13) | the service makes an Ed25519 key at every start, leaves the public half in `/run/social-tunnel-research/reply.pub` (its unit's runtime directory, writable only by its account, removed at stop), and signs the caller's nonce, the path and the reply body; the CLI and the MCP front end refuse a reply without a valid signature | A unix socket instead of TCP: closes the same gap but changes the listener the runner's firewall list already allows and the `Host`/`Origin` checks. A shared token file: any local reader could replay it |

- Door 2 and door 3 were tightened after the independent criteria review and the feature threat model, before any code. Layout: research code lives in `server/` beside the supervisor and ships in the same Linux package. Nothing else in this change is hard to reverse.

## Security Surfaces

| ID | Surface | Control | Requirements |
| --- | --- | --- | --- |
| S2 | New loopback listener reachable by any server process the sandbox firewall admits | Bind `127.0.0.1` only; refuse any request with an `Origin` header or a foreign `Host`; fixed tool verbs | SEC-001, SEC-002 |
| S3 | Rate limit protecting the home IP and the research account | One navigation at a time, global spacing and hourly cap inside the service, not per caller | SEC-003 |
| S5 | Cookies the sites set in the research browser | Profile on tmpfs, deleted at every start and stop; no verb returns cookies, headers or storage; logs hold host and outcome only | SEC-004, SEC-005 |
| S6 | Agent-supplied URL and query; page text returned to an agent | Strict URL parse, allowlist check before any request; output stripped of control characters and flagged `untrusted` | SEC-006, SEC-007 |
| S9 | Social sites as external providers | Fail closed on tunnel down; no retry storms; redirects and subresources off the allowlist aborted | SEC-008, SEC-009 |
| S11 | New units: research service and its guard, root watchdog, root consumer probe | Research unit has no direct egress and no capabilities; the guard limits its uid on loopback; root units run fixed argv with no shell; probe user and slice validated; the watchdog acts only on exit 75 | SEC-010, SEC-011, SEC-012 |

The scoped model is [threat-model.md](threat-model.md). Its gaps G1-G18 are folded into the criteria below, except G7 (no login exists to gate), G16's dependency review (owed in S6) and the level gaps listed under Rollout.

## Criteria

### S1: `doctor` egress tells the truth (P1)

A healthy Mac passes `egress` even when the first allowlist entry has no address.

**Acceptance Criteria**

1. WHEN `doctor` runs the `egress` hop THEN the system SHALL try the first 8 allowlist entries, each as written and with `www.` in front, at the same time, and SHALL pass when at least one name resolves to a permitted public address and accepts TCP on port 443, naming the first such name in list order.
2. IF no tried name resolves and connects THEN the `egress` hop SHALL fail within one connect timeout and its detail SHALL state how many names were tried.

**Independent test:** `doctor` with fake DNS where entry 1 has no record and entry 2 resolves.

### S2: the supervisor recovers and a stuck one alerts (P1)

A supervisor that hit the start limit is started again without a human, and the heartbeat stops while it is down.

**Acceptance Criteria**

3. WHEN `social-tunnel-domains.service` is `failed` with main exit status 75, the SSH unit is active, the provisioning and recovery units are not running and the inhibit flag is absent THEN the watchdog SHALL run `reset-failed` and then `start` on that unit.
4. IF the unit's main exit status is not 75, the SSH unit is not active, the provisioning or recovery unit is running, or a `st-domains-reprovision` process exists THEN the watchdog SHALL start nothing.
5. WHILE `/run/social-tunnel-domains-provision-inhibited` exists the watchdog SHALL start nothing.
6. IF the unit fails again after a watchdog start THEN the watchdog SHALL wait 5, then 15, then 60 minutes between further starts, SHALL make at most 6 starts in 24 hours, and SHALL return to 5 minutes after the unit has stayed active for 60 minutes; it keeps this state in a root-only file under `/run`.
7. WHILE `social-tunnel-domains.service` is `failed` the health check SHALL exit non-zero with reason `supervisor_failed` and SHALL send no heartbeat.
8. IF the health check cannot read the unit's state, or the state is neither `active` nor `failed`, THEN it SHALL exit non-zero with reason `supervisor_state_unknown` and SHALL send no heartbeat.
9. WHILE the set of failure lines of the health check is unchanged, the health check SHALL write those lines on the first failing run and then at most once per 60 minutes, keeping the last set and time in its unit state directory.

**Independent test:** run both scripts against a stub `systemctl` that reports the unit failed.

### S3: `doctor` proves the consumer's side (P2)

The owner sees from the Mac whether the agents can reach the tunnel.

**Acceptance Criteria**

10. WHERE a consumer user and slice are set in the root-owned health config, the consumer probe SHALL run one fixed tunneled HTTPS `HEAD` as itself and one as that user inside that slice, each as a fixed argument list with no shell and a 30-second limit, every 5 minutes.
11. WHEN both probes have run THEN the consumer probe SHALL record `ok` when both succeed, `failed` with reason `consumer_blocked` when only its own succeeds, and `unknown` with reason `tunnel_down` when its own fails.
12. IF the configured user is `root`, is numeric, starts with `-`, or the user or slice does not match its fixed name pattern THEN the probe SHALL run no command and SHALL record `failed` with reason `invalid_config`.
13. WHEN a Mac asks for `devices-v1 status` THEN the reply SHALL carry `consumer` with `state`, `reason` and `ageSeconds` (0 to 86400) only when the result file is a root-owned regular file of at most 512 bytes, read without following links, whose state and reason are in the fixed sets; otherwise the reply SHALL omit `consumer`.
14. WHEN `doctor` reads a consumer result THEN it SHALL show hop `consumer` as `ok`; as `failed` with exit 10 and the fix "allow the tunnel ports in the consumer sandbox's firewall" for `consumer_blocked`; as `failed` with a fix naming the health config for `invalid_config`; and as `skipped` when the state is `unknown`, the field is absent or its age is over 900 seconds.

**Independent test:** in-process SSH server returning each `consumer` state to `doctor`.

### S4: one command returns a page's text (P1)

An agent gets the text of an allowlisted page in one bounded JSON object.

**Acceptance Criteria**

15. WHEN `page_text` receives an `https` URL whose host is on the served allowlist THEN the service SHALL return the page's visible text, cut to `max_chars` from `offset`, with `truncated`, `next_offset` and `untrusted: true`.
16. The service SHALL remove control characters, bidirectional controls and Unicode tag characters from every string field it returns.
17. IF the request body is not one JSON object with only the listed fields, or `max_chars` is outside 1-20000, or `offset` is below 0 THEN the service SHALL answer `invalid_input` and SHALL make no network request.
18. IF the URL is not `https`, carries a port, userinfo or an IP literal, names `localhost`, or its host is not on the served allowlist THEN the service SHALL answer `not_allowlisted` and SHALL make no network request.
19. The service SHALL let a browser request continue only when its URL is `https`, uses port 443, names a DNS host and that host is on the served allowlist, or when its URL is `data:`, `blob:` or `about:`; it SHALL fail every other request from any page, frame, popup or worker.
20. IF the request filter itself fails THEN the service SHALL fail the request it was judging and SHALL answer the call with exit-1 outcome `internal`, never page text.
21. IF the page's main document did not arrive from `127.0.0.1` on a proxy port THEN the service SHALL answer `tunnel_down` with no page text.
22. The research unit SHALL allow network traffic to loopback only, SHALL run as an unprivileged user with no capabilities and no new privileges, and SHALL depend on a guard that limits that user's new loopback connections to the configured proxy ports while letting replies on connections made to the service pass.
23. The service SHALL launch the policy-governed Chrome binary with its sandbox on, with no proxy flag, with its error output discarded, with its disk cache capped at 32 MB, and with a profile on a private memory file system capped at 256 MB that it deletes at every start and stop.
24. IF every proxy port refuses or the proxy answers `CONNECT` with an error THEN the service SHALL answer `tunnel_down`.
25. IF the service cannot read the served allowlist THEN it SHALL answer `tunnel_down` to every call and SHALL start no navigation.
26. The service SHALL run one navigation at a time, start navigations at least 10 seconds apart and allow at most 30 in any 60 minutes; IF a call exceeds this THEN it SHALL answer `rate_limited` with `retry_after_s`; calls refused as `invalid_input` or `not_allowlisted` SHALL not count.
27. IF a navigation has not loaded in 30 seconds THEN the service SHALL stop it and answer `timeout`; a call SHALL scroll at most 5 times and SHALL read at most 200000 characters from the page.
28. IF the main document's HTTP status is 403 or 429 THEN the service SHALL answer `blocked_by_site` with no page text.
29. The service SHALL accept exactly `POST /page_text`, `POST /ad_library_search` and `POST /status`, and SHALL send the browser no input, click, form, upload or caller-supplied script command.
30. The service SHALL listen only on `127.0.0.1:<researchPort>`; IF a request carries an `Origin` or `Sec-Fetch-Site` header or a `Host` other than that address THEN it SHALL answer `403`; IF the method is not `POST` THEN `405`; IF the content type is not JSON THEN `415`; IF the body exceeds 4096 bytes THEN `413`.
31. IF the page is a login wall THEN the service SHALL answer `login_required` with no page text.
32. The service SHALL log only time, tool, host, outcome and character count, and SHALL never log or return cookies, request headers, storage, URL paths or queries, or page text outside the `text` field.
33. WHEN `st-research` runs with `--json` THEN it SHALL print one JSON object and exit with the code listed in Surface for that outcome.
34. WHEN `status` is called THEN the service SHALL return `tunnel` as `up` or `down`, `budget_remaining` for the current 60 minutes and `retry_after_s`, without navigating.

**Independent test:** the service against a fake CDP target and a fake proxy; no browser and no internet.

### S5: Ad Library search as rows (P2)

An agent gets up to 30 ads for a keyword and country as compact rows.

**Acceptance Criteria**

35. WHEN `ad_library_search` receives a valid query, country and limit THEN the service SHALL build the Ad Library URL itself on host `www.facebook.com` and path `/ads/library/`, with the query percent-encoded as one parameter, and SHALL return at most `limit` ads with the fields listed in Surface.
36. IF the query is empty or longer than 100 characters, the country does not match two capital letters, or the limit is outside 1-30 THEN the service SHALL answer `invalid_input` and SHALL make no network request.
37. IF the result page cannot be read into rows THEN the service SHALL answer `extract_failed` and SHALL return no ads.

**Independent test:** extractor against a synthetic result fixture.

### S6: the same tools over MCP (P3)

An agent whose runner loads stdio MCP servers calls the tools natively.

**Acceptance Criteria**

38. WHERE the runner loads stdio MCP servers, `st-research mcp` SHALL offer `page_text`, `ad_library_search` and `status` with the same inputs, outputs and outcomes as the CLI.

**Independent test:** an in-process MCP client lists and calls the three tools.

## Traceability

| ID | Slice | Criteria | Status |
| --- | --- | --- | --- |
| DOC-01 | S1 | 1, 2 | Implementing |
| REL-01 | S2 | 3, 4, 5, 6, 7, 8, 9 | Implementing |
| REL-02 | S3 | 10, 11, 12, 13, 14 | Implementing |
| RES-01 | S4 | 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34 | Implementing |
| RES-02 | S5 | 35, 36, 37 | Implementing |
| RES-03 | S6 | 38 | Implementing |

## Out of scope

| Excluded | Why |
| --- | --- |
| Posting, messaging, following, liking, form filling | Owner constraint: read-only research |
| Signing in to the research account, or any handling of its password, 2FA or cookies | Invariant 5. The research browser's profile is deleted at every start, so no session persists; a signed-in research browser needs a new decision by the owner |
| Instagram and TikTok extractors with rows | They need a session or an unverified public path; `page_text` covers them meanwhile |
| Changing the agentes-runner code or its firewall from this tool | Third-party code; the firewall is the owner's server change |
| A general fetch tool for hosts off the allowlist | The tunnel must not become an open proxy |
| Home-side MCP (`status`, `doctor`, `restart`) | A different tool; stays "Later" in README |
| Automatic installation on the server | Provisioning stays manual and approved per step |

## Assumptions

| Assumption | Chosen default | Rationale | Confirmed? |
| --- | --- | --- | --- |
| Which front end the agents use | Build the CLI first; add stdio MCP after | Agents have a shell today; the CLI costs the same tokens and does not depend on the runner's connector rules | y - user delegated (relayed, see Approval) |
| Session for the research account | Runs logged out; the profile is deleted at every start and stop | The Ad Library is public; storing no cookie keeps invariant 5 without a waiver | y - user delegated (relayed, see Approval) |
| One caller can use the whole hourly budget | Accepted: the limit is global, not per caller | The home IP and the sites see one total; `status` reports what is left | y - user delegated (relayed, see Approval) |
| The hourly count is kept in memory | Accepted: a restart of the service resets it; the 10-second spacing still holds | No stored state to protect; the watchdog does not restart this unit | y - user delegated (relayed, see Approval) |
| Tool inputs in the CLI's arguments | Accepted: a query or URL is visible in the process list inside the sandbox | They are research keywords, not secrets; the service receives them in the request body | y - user delegated (relayed, see Approval) |
| Proxied responses report the proxy as their remote address in CDP | Criterion 21 relies on it | To confirm in the server trial; if false, criterion 21 needs another signal | n |
| Rate limits | 1 at a time, 10 s apart, 30 per hour | Low volume protects the home IP and the account | y - user delegated (relayed, see Approval) |
| Alert channel | The existing Better Stack heartbeat | Already in the package; no new secret | y - user delegated (relayed, see Approval) |
| Research port | One loopback port set at provisioning, outside the ephemeral range | Same rule as the proxy port | n |
| Guard ports when a Mac is added | The operator lists every slot's port in the research config and restarts the guard | Same manual step as the health config's port list | n |
| Served allowlist source | The mandatory Chrome policy file the supervisor writes | Single source already proven by the supervisor | n |
| `systemd` egress filter | `IPAddressDeny=`/`IPAddressAllow=` work in the server's systemd for this unit | To verify in current docs and on a disposable guest before relying on it | n |

**Open questions:** six, listed below.

| # | Kind | Question | Until answered |
| --- | --- | --- | --- |
| 1 | answered 2026-12-13 | Does headless Chrome through the tunnel load the Ad Library without a login? | Yes, on the server, logged out, with Chrome's default headless name. The first document is a 403 check page that reloads itself into the results; the service now waits for that reload inside the 30 s deadline (door 7). Real searches returned rows |
| 2 | answered 2026-12-13 | Can an agent in the runner call a local command or a stdio MCP server? | Yes to both, measured inside `agents-20007.slice` as the agent's account: `st-research status` and `ads` exit 0, and `st-research mcp` lists the three tools. The port was allowed with `agentes-runner services allow tcp/8890`. Whether agentes.chat offers the stdio server to the agent is a setting in its interface, the owner's to switch on |
| 3 | open | Does the owner want a signed-in research browser later? It needs a stored session, so a waiver of "no cookies stored" | Pages behind a login answer `login_required` |
| 5 | answered 2026-12-13 | Network limits of the research uid on the server | Measured: as the research uid another loopback port, its own service port and an external name all fail; a proxy port answers 200 for an allowlisted host and `CONNECT 403` for another; `IPAddressDeny=any` blocks an external address in a transient unit; a client in the agent sandbox gets full replies |
| 6 | partly answered 2026-12-13 | On the server: `systemctl is-active` does NOT work inside the health unit (its dynamic user is refused by the system bus), fixed by a root `ExecStartPre` step that records the state; the health state directory, the watchdog run and the research unit's memory file system work. Still unproven on a real host: a unit stopped by the start limit reports `ExecMainStatus` 75 and `reset-failed` clears the limit (not forced on the live supervisor). Original question: Real systemd behaviour: a unit stopped by the start limit still reports `ExecMainStatus` 75, `reset-failed` clears the limit, `systemctl is-active` works inside the health unit's sandbox, the health state directory persists, and the research unit's memory file system accepts its size option | Criteria 3, 7, 8, 9 are proven against a stub `systemctl` only |
| 4 | open | Is the Better Stack heartbeat configured on the server? | Without it criteria 7 and 8 change only the journal and `systemctl` state |

## Approval

- Decision: "fazer uma rodada de revisão; fazer tudo isso no MCP do túnel; colocar em produção; instalar na VPS; atualizar o web aqui; deixar tudo certinho" and, on the plan and its open questions, "ele fazer a porra do que eu pedi" (treat the plan as approved as written, pick the sensible default for each open question).
- Source: Orca orchestration messages `msg_6cd75d8fcf5b` and `msg_9ba3bb866edd` from the coordinating terminal `term_78d030fe-7ff0-477c-90f0-05a6e37048e0`, which quote the owner. Relayed by another agent; not received from the owner in the builder's own tab.
- Date: 2026-12-13
- Reviewed revision: this file as first presented on 2026-12-13 (working tree, before the first commit on `antoniofulg/mcp-research-tool`)
- Scope: local build, tests, independent review and local commits, then release, server install, replacing the app on the Mac and verification.
- Confirmation for the production steps: message received in the builder's own tab on 2026-12-13, typed by the coordinating session at the owner's request and quoting him: "Pode ir à produção. Vale pro agente, que tá autorizado, que é pra prosseguir." Limits kept: only Social Tunnel's own files and units on the server, a backup of every changed file, no change to Chatwoot, the plaaay-chatwoot bridge, agentes.chat or the @radar browser profile, the allowlist stays as is, and a stop for anything that spends money, needs a new account or widens the allowlist.

## Rollout

The owner approved these steps on 2026-12-13 (see Approval); each one keeps a backup of every file it changes.

1. Trial for questions 1 and 5: one headless Chrome page load through the tunnel on the server, checking the reported remote address; then the negative network probes as the research uid.
2. Release a home build with S1 and the `consumer` hop.
3. Install the changed health script and unit and the watchdog units; enable the watchdog timer; check question 6.
4. Set the consumer user and slice in the health config; enable the consumer probe timer.
5. Create the research user; install `st-research`, the guard and their units; start them.
6. Add the research port to the runner's `services` list (owner's firewall change).
7. Give one agent the command or the stdio MCP entry; run one search; review the journal.

## Observable

| Surface | Decision | Landing |
| --- | --- | --- |
| tools `page_text`, `ad_library_search` | response shape | AC 15, AC 16, AC 35 |
| tools `page_text`, `ad_library_search` | error shape and codes | AC 17, AC 18, AC 24, AC 27, AC 28, AC 31, AC 36, AC 37 |
| all research tools | who may call | AC 30 |
| all research tools | rate limit behaviour | AC 26 |
| all research tools | versioning | n/a - one consumer installed with the same package; fields are additive |
| CLI `st-research` | output format and exit codes | AC 33 |
| CLI `st-research` | flags and defaults | AC 15, AC 35 |
| CLI `st-research` | failure halfway | AC 37 - no partial rows |
| watchdog and consumer probe timers | output and failure | AC 6, AC 12 |
| health check | verbosity | AC 9 |
| `doctor` hops `egress`, `consumer` | text and states | AC 1, AC 2, AC 14 |
| `devices-v1 status` reply | versioning | AC 13 - optional field; the CLI's reply parser ignores unknown keys (the tray reads the CLI's output) |
| skill and README | structure and next step | existing - `skills/social-tunnel/SKILL.md` gains the research commands when S4 ships |

## Sources

- Owner task brief, 2026-12-13 - scope, constraints, and the facts verified on the server.
- `AGENTS.md` safety invariants 1-5 - apply to every slice.
- `docs/security/threat-model.md` T4, T9 and "Later boundaries" - home-IP misuse, untrusted output, limits on any MCP.
- [threat-model.md](threat-model.md) - threats R1-R16 and gaps G1-G18 for this feature.
- Independent criteria review, 2026-12-13 - 1 Critical and 7 Major findings, all folded into door 2, door 3 and criteria 3-34 before the first code.
