## 2026-12-22 — Commands find the project from a subdirectory and name the daemon's workspace (005 §1, §2, §9, §15; 002 §10, §12) — Closes #903

Commands that took the current directory as their workspace now take the nearest directory above it
that is enabled or holds `.claude/monitors`, stopping at the git root. Before, `daemon stop` run in
a subdirectory missed the project's daemon. An explicit `--workspace` and the hook commands behave
as before.

Directories that are not enabled share one daemon. The `status` reply now carries its
`workspacePath`, and `daemon status`, `daemon stop` and `doctor` name it and say when it is not the
current workspace. `doctor` no longer passes `daemon-reachable` for such a daemon.

`init` now reports events that the shared store holds for a directory being enabled, with a command
that reads them. They are not migrated.

Validated by `apps/cli/src/workspace-resolution.test.ts` and
`apps/cli/src/commands/workspace-resolution.integration.test.ts`.
