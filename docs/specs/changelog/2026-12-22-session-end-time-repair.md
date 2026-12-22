## 2026-12-22 — Repair session end times recorded in seconds (002 §3.2, §6.1) — Refs #887

Schema migration 5 copied dormancy times, stored in seconds, into `closed_at`, which holds
milliseconds. A session closed before the upgrade reported an end in January 1970, and a
registration older than its real end could reopen it. Migration 8 scales the affected values.
Migration tests cover the upgrade from released shapes and the repair of an already migrated
database.
