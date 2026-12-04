# Multi-Mac failover checks

Build: `bunx tsc --noEmit`
Run core: `env -u CLAUDECODE taskpolicy -b nice -n 10 bun test tests/devices.test.ts tests/managed-domains.test.ts`
Run UI: `cd app && bunx vitest run src/settings/DevicesTab.test.tsx --reporter=verbose`
Run native: `cd app/src-tauri && taskpolicy -b nice -n 10 cargo test -j 2 --test devices`
Run webkit: `cd app && bunx playwright test e2e/csp.spec.ts --workers 1` (after `vite build`)

## Checks

**C1** - chosen domains list every home in priority order and never DIRECT (MM1)
Proof: run core | [MM1]

**C2** - a single-home policy keeps its exact bytes, and unusable port lists are refused (MM2)
Proof: run core | [MM2]

**C3** - a first start adopts root-installed Macs and an invite adds one behind them (MM3)
Proof: run core | [MM3]

**C4** - a primary invite goes first, and promote reorders without touching keys (MM4)
Proof: run core | [MM4]

**C5** - an invite is single use, expires, and answers every bad attempt the same way (SEC-001)
Proof: run core | [SEC-001]

**C6** - the server stores no invite secret and no private key (SEC-002)
Proof: run core | [SEC-002]

**C7** - key text that could add an option, a line or a second key is refused (SEC-003)
Proof: run core | [SEC-003]

**C8** - revoke removes keys before ending sessions, frees the slot and cuts off the device's requests (SEC-004)
Proof: run core | [SEC-004]

**C9** - a joiner can only join, and an editor cannot join (SEC-005)
Proof: run core | [SEC-005]

**C10** - no slot, no invite account, too many invites and bad input are named (MM5)
Proof: run core | [MM5]

**C11** - states come from live forwards, browser proof, then heartbeats (MM6)
Proof: run core | [MM6]

**C12** - the registry survives a restart, repairs key files from itself and refuses a damaged file (MM7)
Proof: run core | [MM7]

**C13** - one-Mac manifests keep their installed binding; multi-slot manifests need separate ports and accounts (MM8)
Proof: run core | [MM8]

**C14** - adopt-slots may only add: any change to an enrolled identity is refused (SEC-006)
Proof: run core | [SEC-006]

**C15** - every slot needs its own reviewed bind guard and nothing else may be attached (SEC-007)
Proof: run core | [SEC-007]

**C16** - a forward key may open only its own slot's port, and only invites may hold several keys (SEC-008)
Proof: run core | [SEC-008]

**C17** - a silent forward is ended only after the wait and only when another Mac answers (MM9)
Proof: run core | [MM9]

**C18** - provisioning builds one guard per slot and attaches all before detaching the old ones (MM10)
Proof: run core | [MM10]

**C19** - a Mac proves only its own port, and the proof names the Mac that carried it (SEC-009)
Proof: run core | [SEC-009]

**C20** - a code reads back exactly, and nothing incomplete is accepted (MM11)
Proof: run core | [MM11]

**C21** - generated and derived keys load in ssh2, differ, and derive the same way from one secret (MM12)
Proof: run core | [MM12]

**C22** - durations and names have firm limits (MM13)
Proof: run core | [MM13]

**C23** - a Mac that was away adopts the server's proven list, and never an older one (MM14)
Proof: run core | [MM14]

**C24** - a reorder begun by another Mac is followed and acknowledged; one that changes the list is not (MM15)
Proof: run core | [MM15]

**C25** - without the fleet marker an unfinished change of another session is never followed (MM16)
Proof: run core | [MM16]

**C26** - no file is active; anything unreadable is monitor (MM17)
Proof: run core | [MM17]

**C27** - monitor asks for no forward; switching a live run binds and releases without a restart (SEC-010)
Proof: run core | [SEC-010]

**C28** - mode without a run is saved and reported as not running (MM18)
Proof: run core | [MM18]

**C29** - invite then join: fresh 0600 keys, pinned host, atomic files, doctor, and both Macs see each other (MM19)
Proof: run core | [MM19]

**C30** - promote and revoke from any Mac; a revoked Mac is told so (MM20)
Proof: run core | [MM20]

**C31** - a join whose reply was lost finishes with the same keys; a used code fails on another Mac (MM21)
Proof: run core | [MM21]

**C32** - join never trusts a host key that differs from the code's (SEC-011)
Proof: run core | [SEC-011]

**C33** - bad usage exits 2 at once and unmanaged setups answer setup_required (MM22)
Proof: run core | [MM22]

**C34** - a joiner credential cannot send any other command (SEC-012)
Proof: run core | [SEC-012]

**C35** - a new home order is root-only, keeps the list, publishes no DIRECT and later edits keep the order (MM23)
Proof: run core | [MM23]

**C36** - lists every Mac with role, port, state and heartbeat, and says who routes (MM24)
Proof: run UI | [MM24]

**C37** - a newer tray poll replaces the list, and no routing Mac is said plainly (MM25)
Proof: run UI | [MM25]

**C38** - Make Primary sends the shown scope and id and shows a pending order (MM26)
Proof: run UI | [MM26]

**C39** - Revoke asks first; Escape cancels and returns focus; confirming sends it once (MM27)
Proof: run UI | [MM27]

**C40** - Add Mac makes an invite, shows the code and copies through the app (MM28)
Proof: run UI | [MM28]

**C41** - a full server disables Add Mac, and every failure reads as plain words (MM29)
Proof: run UI | [MM29]

**C42** - a server without device management makes no call and says so (MM30)
Proof: run UI | [MM30]

**C43** - the mode switch calls once and keeps the real mode when it fails (MM31)
Proof: run UI | [MM31]

**C44** - Set Up joins with the pasted code, cleans line breaks and clears the field (MM32)
Proof: run UI | [MM32]

**C45** - a refused code keeps the text and explains; a failed check after joining is not hidden (MM33)
Proof: run UI | [MM33]

**C46** - a Mac in monitor mode can edit the list the server has proven (MM34)
Proof: run UI | [MM34]

**C47** - argv is fixed and refuses text that is not a name or id (MM35)
Proof: run native | mm35_argv_is_fixed_and_refuses_text_that_is_not_a_name_or_id ... ok

**C48** - only complete consistent replies are read (MM36)
Proof: run native | mm36_only_complete_consistent_replies_are_read ... ok

**C49** - the join code stays out of argv (SEC-013)
Proof: run native | sec013_the_join_code_stays_out_of_argv ... ok

**C50** - the menu names the routing mac lists every mac and offers both modes (MM37)
Proof: run native | mm37_the_menu_names_the_routing_mac_lists_every_mac_and_offers_both_modes ... ok

**C51** - monitor is not a failure and its icon follows the fleet (MM38)
Proof: run native | mm38_monitor_is_not_a_failure_and_its_icon_follows_the_fleet ... ok

**C52** - Devices and the invite dialog fit the window with no CSP violation (MM39)
Proof: run webkit | [MM39]

**C53** - Revoking a Mac ends its invites; any invite can be cancelled (SEC-014)
Proof: run core | [SEC-014]

**C54** - A key any account already uses is refused (SEC-015)
Proof: run core | [SEC-015]

**C55** - Every slot's port stays listed; no invite for an unlisted port (MM41)
Proof: run core | [MM41]

**C56** - A Mac catches up on a published change (MM42)
Proof: run core | [MM42]

**C57** - A revoked Mac leaves and joins again (MM43)
Proof: run core | [MM43]

**C58** - Cancel Invite ends an unused invite (MM40)
Proof: run UI | [MM40]

**C59** - A tunnel nobody routes is not shown as healthy; mode and join failures are named
Proof: run native | mm44_a_tunnel_nobody_routes_is_not_shown_as_healthy_and_an_unapplied_mode_is_named ... ok

**C60** - Losing the server clears the Mac list
Proof: run UI | [MM45]

**C61** - A new invite code survives a lost server and tab changes
Proof: run UI | [MM46]

**C62** - The join result stays visible
Proof: run UI | [MM47]

**C63** - A failed route shows in the strip
Proof: run UI | [MM48]

**C64** - An active Mac whose tunnel is down can edit the proven list
Proof: run UI | [MM49]

**C65** - The health check follows Chrome's order and rules
Proof: run core | [MM50]

**C66** - A lost receipt is sent again
Proof: run core | [MM51]

**C67** - leave never deletes hand-made keys, waits for a join, and can be repeated
Proof: run core | [MM52]

**C68** - Two joins at once cannot break each other
Proof: run core | [MM53]

**C69** - A server without device commands is not reported as broken
Proof: run core | [MM54]

**C70** - A silent home Mac does not make Chrome look broken
Proof: run core | [MM55]

**C71** - An unsaved list heals, and proves nothing until then
Proof: run core | [MM56]

**C72** - Accepted keys are never replaced by another invite
Proof: run core | [MM57]

**C73** - Shared domains count as verified only while a Mac is proven to route
Proof: run UI | [MM58]

**C74** - Removing a domain keeps typed text
Proof: run UI | [MM59]

**C75** - The check after a join waits for the tunnel
Proof: run native | mm60_the_check_after_a_join_waits_until_the_tunnel_has_been_up_for_a_while ... ok

**C76** - A revoke cut short is finished; a claim clears every old key
Proof: run core | [SEC-016]

**C77** - Each role account is bound to its own slot and role
Proof: run core | [SEC-017]

**C78** - A Mac whose dead session was ended may return at once after a shared outage
Proof: run core | [MM61]

**C79** - A new session does not inherit the silence before it
Proof: run core | [MM62]

**C80** - A flapping Mac is still held out
Proof: run core | [MM63]

**C81** - A Mac held out for an old list gets no free pass
Proof: run core | [MM64]

**C82** - Doctor skips the Mac list when a single Mac's tunnel is off
Proof: run core | [MM65]

**C83** - Doctor blames a stuck run for a site on its live list
Proof: run core | [MM66]

**C84** - The app's captured replies match the CLI
Proof: run core | [MM68]

**C85** - Reconnect starts a tunnel that stopped with exit 13
Proof: `cargo test --test supervisor` | mm67_a_join_starts_the_tunnel_that_stopped_for_the_old_servers_key ... ok

**C86** - The app reads what the CLI prints
Proof: run native | mm68_the_app_reads_what_the_cli_really_prints ... ok

**C87** - A lost enrollment ends the Mac list
Proof: `cargo test --lib` | mm69_a_lost_enrollment_ends_the_mac_list_even_when_the_config_is_unchanged ... ok

**C88** - A failed last step of join is undone
Proof: run core | [MM70]

**C89** - A second invite keeps keys that were sent
Proof: run core | [MM71]

**C90** - Run reads its files under the lock
Proof: run core | [MM72]

**C91** - A run during a leave says so
Proof: run core | [MM73]

**C92** - A join that worked or timed out is checked again
Proof: run native | mm74_a_join_that_worked_or_timed_out_is_checked_again_and_one_that_failed_is_not ... ok

**C93** - The check after a join is a new one
Proof: `cargo test --test supervisor` | mm75_the_check_after_a_join_waits_for_an_older_check_and_then_runs_its_own ... ok

**C94** - The Mac list is dropped with its enrollment
Proof: run native | mm76_the_mac_list_is_dropped_when_its_enrollment_changes_or_is_lost_and_old_reads_do_not_return ... ok

**C95** - A failure found after a join is shown
Proof: run UI | [MM77]

**C96** - A timed-out join shows its result when known
Proof: run UI | [MM78]

**C97** - Screens show the server's real list, promotion and revoke
Proof: run UI | [MM79]

**C98** - Screens show a real invite and a refused revoke
Proof: run UI | [MM80]

**C99** - Screens show a real join and a used code
Proof: run UI | [MM81]

**C100** - A join result ends with a new join and with time
Proof: run UI | [MM82]

**C101** - A leave ends the join result
Proof: run UI | [MM83]

**C102** - A removed Mac's processes end on Linux
Proof: the command in `tests/linux-sessions-proof.ts` | [M5]

## Not proven here

The real server ingress refusing a joiner's other commands (it needs root); a route change through a real authority and Chrome; real SSH sessions ending on revoke; the eBPF guards, the systemd units and `adopt-slots` on a real Linux server; failover in a real Chrome; macOS tray clicks by hand.
