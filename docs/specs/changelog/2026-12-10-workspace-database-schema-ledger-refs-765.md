## 2026-12-10 — Workspace database schema ledger (002 §3.2, 004 §3.4, Refs #765)

Workspace databases record each numbered migration in a dedicated ledger in the same transaction as
its schema changes. The first migration establishes the baseline for released databases and preserves
their SQLite `user_version` header. An opener checks the ledger under a writer lock after connection
setup and reports a version mismatch if the database is newer than the release.
An incompatible table at the ledger name is refused before applying any migration, including
when its name uses different capitalization.
