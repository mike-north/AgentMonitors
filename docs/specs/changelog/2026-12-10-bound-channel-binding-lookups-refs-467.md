## 2026-12-10 — Bound channel binding lookups during idle reaping (006 §12.8) — Refs #467

The daemon verifies the workspace before looking up a heartbeat's socket. Each scan shares
a 50 ms budget for native path lookups and skips records whose binding cannot be resolved
within that budget. Shutdown interrupts the wait.

The website documents the accepted idle interval and the protection a channel heartbeat
can provide after the last session closes. Restart channels after upgrading to prevent
older processes from deleting a live heartbeat after a wall-clock change.
