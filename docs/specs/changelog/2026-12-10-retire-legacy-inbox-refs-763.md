## 2026-12-10 — Retire the legacy inbox (002 §3.2, §12, 005 §5, Refs #763)

Pending deliveries are stored in the runtime event log and its session projections. Migration 2
removes the legacy `inbox_items` table when the runtime opens a database. This applies to both
database locations and preserves their existing files and runtime state.

Use `events list --session <id> --unread` and `events ack --session <id>` in place of the retired
inbox commands. The CLI regression test resumes a dormant session after a daemon restart and
acknowledges two events recorded during its absence.
