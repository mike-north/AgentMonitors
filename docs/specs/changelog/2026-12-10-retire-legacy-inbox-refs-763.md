## 2026-12-10 — Retire the legacy inbox (002 §3.2, §12, 005 §5, Refs #763)

Pending deliveries are stored in the runtime event log and its session projections. Migration 2
renames `inbox_items` to `legacy_inbox_items` in both database locations, even when it is empty.
The archive preserves rows written by the former `InboxService` API, including acknowledgement
history, and is available through SQLite with `SELECT * FROM legacy_inbox_items;`.
A pre-existing table, index, or view using the archive name blocks the upgrade with a diagnostic
identifying the database and each conflict. Triggers keep their separate namespace. Recover a view
by recreating it under a new name, recreating dependent views with the new reference, and dropping
the old definition in one transaction before reopening.
Pre-ledger releases can recreate an empty `inbox_items` table that the current runtime ignores.

With the daemon running, use `events list --session <id> --unread` and
`events ack --session <id>` to manage runtime deliveries. The CLI regression test resumes a dormant
session after a daemon restart and acknowledges two events recorded during its absence.
