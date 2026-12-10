## 2026-12-10 — Retire the legacy inbox (002 §3.2, §12, 005 §5, Refs #763)

Pending deliveries are stored in the runtime event log and its session projections. Migration 2
renames `inbox_items` to `legacy_inbox_items` in both database locations, even when it is empty.
The archive preserves rows written by the former `InboxService` API, including acknowledgement
history, and is available through SQLite with `SELECT * FROM legacy_inbox_items;`.
Pre-ledger releases can recreate an empty `inbox_items` table that the current runtime ignores.

With the daemon running, use `events list --session <id> --unread` and
`events ack --session <id>` to manage runtime deliveries. The CLI regression test resumes a dormant
session after a daemon restart and acknowledges two events recorded during its absence.
