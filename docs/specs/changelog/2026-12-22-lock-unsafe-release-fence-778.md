## 2026-12-22 — Older releases that lose their database locks can no longer overwrite committed events (002 §3.1, §3.2, §10.1; 003 §3.2; 008 §3.4) — Refs #778

- Migration 8 adds triggers that refuse row writes from releases bundling SQLite 3.49 or older.
  Core 0.11 through 0.13 lose their SQLite locks after opening a database, so their commits and a
  newer process's could overwrite each other. The refused write reports that the process must be
  restarted on the newer release. 002 §3.2 lists the cases the triggers cannot cover.
- Migration 8 also creates an empty, fenced `inbox_items`, so an older release that opens an
  upgraded database no longer recreates that table and writes to it.
- Opening a database no longer opens files whose mode is already private, so two copies of core in
  one process keep their locks.
- `daemon once` observes `file-fingerprint` in the child process `daemon run` uses, so a glob that
  matches the workspace database cannot release its locks.

Validated by `libs/core/src/storage/db-mixed-version.test.ts`, `libs/core/src/storage/db-visibility.test.ts`
and `apps/cli/src/commands/daemon-once-database-lock.integration.test.ts`.
