## 2026-12-10 — Check heartbeat refreshes after binding resolution (006 §12.8) — Refs #467

The reaper rereads candidate heartbeats after binding resolution before applying their leases.
A write published during the wait can renew protection even when the previous lease has expired.
Before stopping, the daemon also checks for newly published heartbeats.
