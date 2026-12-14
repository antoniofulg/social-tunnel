# Research tool - threat model

Status: provisional. It models [plan.md](plan.md) and [checks.md](checks.md) before any code exists. Nothing here is verified enforcement. It extends the product model in [docs/security/threat-model.md](../../../docs/security/threat-model.md); ids A1-A7, S1, S2, N1, D1, P1 and B1-B8 keep their meaning there. New ids start at A8, B9 and R1. Anything marked (assumption) was not verified.

## Scope and evidence

- In scope: the research service, its Chrome, `st-research` CLI and stdio MCP, the watchdog timer, the consumer-probe timer, the `consumer` field in `devices-v1 status`, and the new `st-domains-health` check.
- Evidence: plan.md (Flow, Landing doors 1-6, Security Surfaces S2/S3/S5/S6/S9/S11, AC 1-27), checks.md (C1-C27), `AGENTS.md` invariants 1-5, `server/linux/README.md` (accounts, bind guard, recover unit, health timer).
- Not in scope: the agent runner and its firewall (third party, must not be patched), Meta's or Instagram's own defences, the home proxy parser (modelled as T1-T2).
- Owner limits that bound the model: never an open proxy; allowlist only; read-only, low volume; no credentials, cookies or tokens handled, stored or logged; page content is untrusted; other VPS services serve customers.

## What changed

| ID | New or reused | Item |
| --- | --- | --- |
| A8 | new | Research Chrome profile (0700, may later hold the research account's session cookies) |
| A9 | new | Other services and customers on the VPS, reachable on loopback or unix sockets |
| A10 | new | Agent context integrity: text returned by the tool becomes model input |
| A11 | new | Root units' authority (watchdog, probe) and the supervisor's restart discipline |
| A2, A4, A5, A7 | reused | Home IP, account standing, server integrity, truth of status and doctor |
| S1 | reused | Any server process the sandbox firewall admits; a prompt-injected agent is the main case |
| S2 | reused | Hostile web content, now in the research Chrome (new renderer, new profile) |
| D1 | reused | Malicious dependency; now includes the MCP SDK and its transitive tree |
| P1 | reused | Allowlisted platform; user-generated text on it is still hostile input |
| B9 | new | Caller to `127.0.0.1:<researchPort>` (HTTP, no caller identity) |
| B10 | new | Research service to Chrome over the private CDP pipe |
| B11 | new | Research Chrome to anything on server loopback or unix sockets (allowed by `IPAddressAllow=localhost`) |
| B12 | new | Tool output to an LLM agent's context (server-side twin of B7) |
| B13 | new | Root timers to `systemctl`, `systemd-run` and root-owned config |
| B14 | new | Consumer result file to `devices-v1 status` to Mac `doctor` |
| B1 | reused | Chrome and the supervisor still reach the proxy ports; the research service is one more B1 client |

```mermaid
flowchart LR
  AG["agent / any process (S1)"] -- "B9 HTTP, no identity" --> SVC["research service"]
  SVC -- "B10 CDP pipe" --> CH["research Chrome (A8 profile)"]
  CH -- "mandatory PAC (assumed to apply)" --> PX["proxy ports (B1)"]
  CH -. "B11 loopback + unix sockets" .-> OTH["other VPS services (A9)"]
  PX --> HOME["home allowlist proxy (real boundary)"]
  SVC -- "B12 JSON, untrusted" --> AG
  WD["root watchdog (B13)"] --> SUP["supervisor unit"]
  CP["root probe (B13)"] --> RF["result file (B14)"] --> SUP
```

## Threats

L and I are l/m/h. "Control" cites the plan; "none" means the plan has no control.

| ID | Actor -> entry | Abuse path | Asset | Control in plan | L / I | P |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | S2, S1 -> B11 | Page redirects, loads a subresource, opens a WebSocket, starts a service worker or popup toward `127.0.0.1:<other port>`, `[::1]`, `localhost` or a non-443 port. Chrome bypasses the proxy for loopback and the unit allows loopback, so the request reaches other VPS services (databases, admin UIs, the supervisor's sockets) | A9, A5 | AC 14 / C14 (host check on redirect and subresource; says nothing of scheme, port, WebSocket, workers, new targets) | m / h | **High** |
| R2 | S2 (agent's own browser), S1 -> B9 | A web page in any browser on the VPS sends `GET`/`POST` to `127.0.0.1:<researchPort>`, or DNS rebinding points a name at it. A top-level or `<img>` GET carries no `Origin`, and `Host` is correct, so AC 20 passes it. Result: navigations made on the home IP at a page's request | A2, A4 | AC 20 / C20 (`Origin` and `Host` only) | m / m | **Medium** |
| R3 | S1 -> B9 | Any admitted process spends the shared 30/hour budget (denial for the real agent) or uses the tool as a scraper from the home IP. No caller identity | A2, A4, A6 | AC 18 / C18 (global cap, one navigation) | h / m | **Medium** |
| R4 | none (config drift) -> B10/B11 | The research Chrome is not under the mandatory policy: other binary (`chromium`, snap, different policy dir), `--user-data-dir` or a flag that changes proxy handling, or a second installed Chrome the policy audit misses. Then non-chosen hosts go `DIRECT`; only the unit egress filter and the AC 14 check stand | A2, A4 | Plan says "reuses the mandatory policy unchanged"; no check that it applies. C15 reads the unit text only | m / m | **Medium** |
| R5 | S1, S2, D1 -> A8 | Cookies in the profile are read or sent out: another process reads the 0700 dir (backup agent, root job, core dump, crash report), a page script or `page_text` returns account-bearing text, or a CDP verb leaks storage. Today the profile is logged out; a later owner login changes the impact | A8 | AC 19, AC 22 / C19, C22 (no storage verb, logs hold host and outcome) | l now / h after login | **Medium** (High after login) |
| R6 | S2, P1 -> B12 | Prompt injection: ad copy, page text, `title`, `page_name` or `link_domain` carry instructions, bidi or zero-width characters, Unicode tag characters, ANSI or fake JSON. The agent holds a shell, so the impact is code execution and credential use on the VPS | A10, A5, A2 | AC 12, AC 24, `untrusted: true` / C12 (control characters only; flag is advisory) | h / h | **High** |
| R7 | S1, S2 -> B9/B10 | Exhaustion of a shared VPS: hung navigation, infinite redirect or download, huge DOM, zombie Chrome after a crash, memory growth, slow listener connections. Customers' services share the host | A9, A6 | AC 18 (one at a time); `timeout` outcome exists but no deadline, no cgroup limit | m / h | **High** |
| R8 | S1, S2 -> logs | Log injection or leaks: Chrome stderr and CDP error text carry full URLs with queries; MCP SDK logging; hostile text in a "host" field forges lines; the ad query sits in `argv` visible to every user | A8, A10, A7 | AC 22 / C22 (service log fields only; says nothing of Chrome stderr or argv) | m / m | **Medium** |
| R9 | S1 -> B13 | Watchdog command construction: `PATH`, config or state file read from a writable place, symlinked `/run` state, a unit name taken from config | A11, A5 | S11 "fixed commands"; C3-C5 test behaviour against a stub only | l / h | **Low** |
| R10 | none -> A11 | Restart storm and masked faults: the watchdog starts the supervisor every 5, 15, 60 minutes forever, including after a protected-config or bind-guard failure that the Linux README says needs local review. Each start launches Chrome and re-proves the forward | A11, A5, A2 | AC 3-5 / C3-C5 (backoff and inhibit flag; no failure-reason filter, no daily cap) | m / h | **High** |
| R11 | S1 (agent uid) -> B13 | Root probe runs `systemd-run --uid --slice` with config values. A value like `root`, `-x`, a path or a user the owner did not mean runs as that user. The child runs as the agent's uid: its output, PATH or a writable binary can steer the root script that records the result | A11, A5, A7 | AC 9 / C9 (name pattern only) | l / h | **Medium** |
| R12 | S1 -> B14 | A process forges or replaces the result file (wrong mode, symlink), or a reason string from the child reaches the Mac. `doctor` then shows `consumer ok` while agents cannot reach the tunnel | A7 | AC 10 / C10 (shape, absence); none for file ownership | l / m | **Low** |
| R13 | none -> health | `st-domains-health` misreads unit state: `systemctl show` fails inside its sandbox and reads as "not failed", or alert text echoes unit output | A7 | AC 6, AC 7 / C6, C7 (failed state only) | l / m | **Low** |
| R14 | D1 -> build, B12 | A compromised MCP SDK or transitive package runs in the agent's process (agent's environment and files) and in the research service. A fourth binary is shipped to root-owned `/usr/local/bin` | A10, A5, A3 | Door 6 (pinned exactly) / C27 (function only) | l / h | **Medium** |
| R15 | S2 -> B10/B11 | Renderer or browser compromise by a hostile page: `--no-sandbox` fallback, user namespaces off, unix sockets (docker, D-Bus, supervisor authority) reachable as the research user, writable paths, syscall surface | A9, A8, A5 | Door 3, AC 15 / C15 (unprivileged user, `NoNewPrivileges`, no caps, `IPAddressDeny`; AF_UNIX not covered) | l / h | **High** |
| R16 | S1 -> B9 | Ad Library URL smuggling: `query` with `&`, `#`, `%` or newline adds parameters or hosts; `country` or `active_only` accept unusual values. GET links on allowlisted sites (logout, follow) may act once an account is signed in | A2, A4, A8 | AC 24-25 / C24-C25 (URL built by the service, length and format checks) | l / m | **Low** |

## Gaps

Each gap is a threat whose control is missing or weaker than the threat. Each requirement is testable.

| Gap | Threat | Requirement the builder turns into a check |
| --- | --- | --- |
| G1 | R1 | The request filter decides on scheme, host and port, not host alone. It passes only `https` to an allowlisted name on 443, and aborts `ws`, `wss`, `http`, `data`, `file`, `blob` to other origins, IP literals, `localhost` and `.localhost`. A fake CDP target proves it for redirects, subresources, WebSocket, a service-worker script and a popup. |
| G2 | R1 | The filter covers every CDP target (auto-attach with wait for debugger, workers, new pages). A filter error, a detached session or an unattached target fails the navigation closed and kills the page. |
| G3 | R1, R15 | The service refuses to start unless the unit blocks other loopback ports. Preferred control: a firewall rule or `SocketBindDeny`/`IPAddressAllow=` list that names only the proxy ports plus the service port, not all of `localhost`. If the owner keeps `localhost`, the unit also sets `InaccessiblePaths=` for every unix socket the research user could open (docker, D-Bus, `/run/social-tunnel-domains`). Test reads the unit text; kernel proof is owed on the server. |
| G4 | R2 | The listener answers only `POST` with `Content-Type: application/json`. It returns 403 when any `Sec-Fetch-*` or `Origin` header is present. Test: a `GET`, a form POST, `text/plain` and a request with `Sec-Fetch-Site: cross-site` all fail and make no navigation. |
| G5 | R3 | `status` reports `budget_remaining` per window and the journal logs every `rate_limited` count. Decide in writing whether one caller may starve the others (see open question 3). Option for the builder: reserve part of the hourly cap per calling uid via `SO_PEERCRED` on a unix socket instead of TCP. |
| G6 | R4 | At start and before each navigation the service reads the effective proxy settings from the research Chrome (`chrome://policy` over CDP, or a read of the policy file the supervisor writes) and answers `tunnel_down` unless `ProxyPacMandatory` is true and the PAC lists the allowlist. The launch line has no `--proxy-server`, `--no-proxy-server`, `--proxy-bypass-list` or `--host-resolver-rules`, and the binary path equals the one the supervisor pins. Test: a fake policy without the mandatory flag yields `tunnel_down` and zero navigations. |
| G7 | R5 | The profile directory is excluded from backups and snapshots, core dumps are off (`LimitCORE=0`), crash reporting is off, `umask 0077`, and no file in it is ever opened by the service itself. Before any owner login: a test that walks every response field and log line for the strings `cookie`, `set-cookie`, `authorization`, `localStorage`, and a rule that `page_text` on a logged-in page returns `login_required` or is refused until the owner signs off. |
| G8 | R6 | Every returned string field (`text`, `title`, `page_name`, `link_domain`, `text` in ad rows) is normalised the same way: strip C0/C1 controls, bidi and zero-width characters, Unicode tag characters U+E0000-E007F, ANSI; `link_domain` must match a hostname pattern or become `null`. The CLI and MCP place `untrusted: true` and a one-line warning in a field the model sees (the MCP content text, not only structured JSON). The MCP server exposes only the three read tools and no resources or prompts. Test: a fixture page of hostile strings never reaches output unchanged. |
| G9 | R7 | Set and test: per-navigation deadline (for example 45 s, kill the page target); DOM text read cap (for example 2 MiB) before slicing; `MemoryMax`, `TasksMax`, `CPUQuota` and `LimitNOFILE` in the unit; `KillMode=control-group`; no more than one live Chrome; Chrome restarted after N navigations or on any crash. Listener: header and body size cap, 10 s read deadline, 4 concurrent connections. Test: a fake target that never loads answers `timeout` within the deadline and leaves no child. |
| G10 | R8 | Chrome stderr goes to `/dev/null` or a filter that keeps no URL; the service logs no CDP error text, only fixed outcome words; the MCP SDK's logger is silent on stderr. The ad `query` and `url` travel on stdin or in the HTTP body, never in `argv`. Test: a spawned CLI run with a secret-shaped query leaves it out of the child's argv and the journal. |
| G11 | R9 | Both root scripts use absolute paths, set `PATH`, read only the root-owned config (mode check on the file and parent), write state in a root-only 0700 directory with `O_NOFOLLOW`, and take unit names from constants. Test: a symlinked state file and a hostile `PATH` change nothing. |
| G12 | R10 | The watchdog starts the supervisor only when its failure reason is a start limit or exit status 75 (`forward_receipt_unproven`). It starts nothing after any protected-config, attestation or bind-guard failure, and it never starts the SSH or provision units. It writes one journal line per start and stops after 6 starts in 24 hours until the owner clears it. Test: a stub reporting an attestation failure yields no `start`. |
| G13 | R11 | The pattern rejects `root`, uids under 1000, names starting with `-` or `+`, any `/`, and slices that do not end in `.slice`. The root script builds argv as an array (no shell), uses `systemd-run -- <absolute path>`, passes no environment, runs only root-owned binaries, and maps the child's exit code to a fixed reason enum without reading its output. Test: each bad value runs no command; a child that prints a long hostile string records only an enum. |
| G14 | R12 | The result file is root-owned 0644 in a root-owned directory, written atomically. The supervisor reads it with `O_NOFOLLOW`, checks owner and mode, accepts only the reason enum, rejects a future timestamp and clamps `ageSeconds`. Test: a wrong-owner file, a symlink and an unknown reason all give `unknown`. |
| G15 | R13 | `st-domains-health` treats any `systemctl show` failure, an empty value or an unknown state as unhealthy: no heartbeat, reason `supervisor_unknown`. Test: a stub that errors withholds the heartbeat. |
| G16 | R14 | Commit the lockfile; install with `--frozen-lockfile --ignore-scripts`; list the full transitive set in the plan or PR and re-check it on each bump; bundle only the stdio transport. A test shows `st-research mcp` opens no socket except the loopback research port and reads no environment variable other than the port. Record the SHA-256 of each shipped binary in the package notes. |
| G17 | R15 | The unit sets `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `PrivateDevices`, `ProtectProc=invisible`, `ReadWritePaths=<profile>`, `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`, `SystemCallFilter=@system-service`, `RestrictNamespaces` as Chrome needs, and `CapabilityBoundingSet=`. The launch line never has `--no-sandbox`; if the Chrome sandbox cannot start, the service exits. Test reads the unit and the argv. Kernel behaviour is owed on the server. |
| G18 | R16 | `query` is encoded with `URLSearchParams`; `country` is upper-case `[A-Z]{2}`; `active_only` is boolean. Test: `&x=1`, `#`, `%0a` and a full URL in `query` stay inside one parameter. Until a login exists, no change; before any owner login add a deny list for GET paths that act (logout, follow, like). |

## Residual risks the owner accepts by shipping

| Risk | Why it stays |
| --- | --- |
| Kernel enforcement of `IPAddressDeny=`/`IPAddressAllow=` is provable only on the server | C15 reads unit text. Plan assumption "systemd egress filter" is unconfirmed. Owed at rollout step 5 on a disposable guest |
| Home IP reputation under research load | The cap is 30 per hour, global, but the Ad Library or Instagram may still flag the home address. Owner says low volume |
| Site terms of service | Reading Ad Library and profiles by automation may breach terms. Account and IP bans are possible |
| Hostile page text still reaches an agent | `untrusted` and sanitising lower the risk; they do not remove it. The agent's own permissions are the last control |
| The home proxy is the only real network boundary | A bug in T1-T2 controls (existing) defeats the research service's allowlist as well |
| Any admitted process can use the tool | Same stance as T4: no caller identity at B9 |
| Real Chrome on the Ad Library through the tunnel is unproven | Open question 1 in the plan |

## Open questions

| # | Question | If the answer is no or unknown |
| --- | --- | --- |
| 1 | Does the Chrome policy directory (`/etc/opt/chrome/policies/managed`) apply to the binary the research user launches? Which binary path will it use? | R4 becomes High and G6 blocks go-live |
| 2 | Which other services listen on loopback or unix sockets on this VPS (customers' apps, databases, docker)? | R1 and R15 impact stays High; G3 must name each one |
| 3 | Should one agent be able to use the whole hourly budget? | G5 option applies; otherwise accept R3 as is |
| 4 | Does the server's systemd honour `IPAddressDeny=` for this unit (cgroup BPF)? | The unit egress filter is not a control; R1 and R4 rise to High |
| 5 | Is the MCP SDK's install tree free of install scripts and network clients on the stdio path (assumption: it pulls an HTTP stack)? | R14 rises to High until G16 is met |
| 6 | When the owner signs the research account in, who deletes cookies on revoke, and is the profile ever backed up? | R5 becomes High; G7 gates the login |

## Coverage and limits

- B9-B14 each map to threats: B9 R2, R3, R16; B10 R4, R15; B11 R1, R15; B12 R6, R14; B13 R9, R10, R11; B14 R12, R13.
- Priority count: High 5 (R1, R6, R7, R10, R15), Medium 7 (R2, R3, R4, R5, R8, R11, R14), Low 4 (R9, R12, R13, R16).
- Not covered: Chrome vulnerabilities in themselves, platform-side bot detection, the third-party runner's own sandbox, home-side changes (S1 `doctor` egress is a read of allowlist names and reuses the existing resolver guard).
- No code, no server access and no network host was used. Rankings assume the worst case on the open questions.
