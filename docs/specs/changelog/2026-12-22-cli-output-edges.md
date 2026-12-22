## 2026-12-22 — Small output fixes for `monitor test`, `monitor history` and `post` (005 §6) — Refs #895

`monitor test` no longer reports a body size for an api-poll `status-code` monitor, which never
reads the body, and no longer crashes with `EPIPE` when its reader closes the pipe early.
`monitor history` prints ISO timestamps without a daemon, as it does with one. `post` names the
option that needs `--require-ack` instead of printing a schema error.

Validated by `apps/cli/src/commands/output-edges.integration.test.ts`.
