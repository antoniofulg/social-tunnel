# Multi-Mac failover

Written alongside the build, after the request was approved as the plan. It was not reviewed as a separate plan.

## Problem

One Mac carries all tunnel traffic. If it is off, the chosen sites fail. The owner wants a second Mac to take over, to see all Macs from any of them, and to add a Mac without editing files or copying keys.

## Flow

1. The server holds an ordered list of slots. The PAC lists each slot's port in order and never `DIRECT`.
2. An enrolled Mac makes a one-time invite. A new Mac joins with it and makes its own keys.
3. Every Mac reads the list and edits domains over its own SSH channel. Edits reach the others.
4. A Mac in monitor mode opens no forward but can still read and edit.

## Security Surfaces

| ID | Surface | Control | Requirements |
| --- | --- | --- | --- |
| S2 | Join command, open to whoever holds an invite | One use, expiry, pinned host key, join-only account | SEC-001, SEC-005, SEC-011, SEC-012, SEC-015 |
| S3 | Device sessions and revocation | Keys removed before sessions end; requests refused; its invites end | SEC-004, SEC-014 |
| S4 | Devices named by id | Any enrolled Mac may manage all; a Mac proves only its own port | SEC-004, SEC-009 |
| S5 | Invite code and device keys | Secret never stored on the server; code kept out of argv; keys never leave their Mac | SEC-002, SEC-013 |
| S6 | Key text written to `authorized_keys` | Strict parse and fixed prefix | SEC-003, SEC-008 |
| S10 | Registry and enrollment files | Damaged file refused; migration may only add | SEC-006 |
| S11 | Ports and kernel bind guards per slot; monitor mode | One reviewed guard per slot; monitor forwards nothing | SEC-007, SEC-010 |

## Out of scope

Detecting the home network (reading the Wi-Fi name needs Location permission and is not deterministic), more than four Macs, and automatic server installation.
