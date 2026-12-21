## 2026-12-21 — Record host-process evidence on Claude Code sessions (002 §3.2, §6.3; 007 §4.4) — Refs #396

Step 1 of host-process liveness. A Claude Code `SessionStart` hook walks up its own process
ancestry to the `claude` process and records its pid and start identity on the session, or
`unknown` with a reason when the walk is ambiguous: a missing parent, wrapper shells that reach
pid 1, an unrecognised intermediary, more than one `claude` ancestor, or a candidate whose identity
changes during the walk. Migration 5 adds the evidence columns to `agent_sessions`; existing
sessions keep `NULL`.

Detection is gated behind a verified-surfaces list that is empty, so every Claude surface records
`unknown` until a live trace confirms the CLI's hook ancestry. A headless `session open` records
nothing. No suspension or reaping behaviour changes: §6.2's inactivity rule still applies.

Validated by `libs/core/src/process/host-process.test.ts` (injected process tables, including pid
reuse) and the `host-process evidence migration` case in
`libs/core/src/storage/db.migration.test.ts`.
