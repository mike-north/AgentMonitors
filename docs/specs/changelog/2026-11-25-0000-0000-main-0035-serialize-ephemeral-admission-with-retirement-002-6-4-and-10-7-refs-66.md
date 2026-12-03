## 2026-11-25 — Serialize ephemeral admission with retirement (002 §6.4 and §10.7) — Refs #667

Notify admission and held-work flushes check the declaration and owner liveness under their
immediate SQLite writer transaction. Queued evaluations and outstanding observations cannot
recreate held work after cancellation, session end or inactivity retirement, including across
separate connections. Explain gives any persisted hold precedence over a historical disposition,
matching doctor's view of inconsistent state.

