## 2026-12-22 — `events list` reads a workspace's events without a session (005 §11.1) — Closes #866

`events list` no longer requires `--session`. Without it, the command lists the workspace's
materialized events read-only, through the daemon or the no-daemon store path, with no per-session
delivery state read or changed; ephemeral-monitor events and direct posts stay session-only. Both
modes gain `--since <iso>`, `--limit <n>` and `--format id`. In the workspace listing, `--unread` and
`--since-baseline` are refused, and an unknown `--monitor` id exits 1 naming it. `--session` listing
and `events ack` behave as before. The workspace listing also refuses `--monitor message/post` and
`ephemeral:` ids, refuses a daemon that serves another workspace and database (new `scope` IPC
method), and creates no store when the workspace has none.

Validated by `apps/cli/src/commands/events-workspace.integration.test.ts`.
