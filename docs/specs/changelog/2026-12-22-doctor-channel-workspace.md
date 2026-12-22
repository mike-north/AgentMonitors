## 2026-12-22 — `doctor` flags a channel bound to an unmonitored workspace (005 §15, 006 §12.4) — Closes #824

A channel server launched from `$HOME` binds the home-directory workspace. It connected and read as
healthy, but no monitor event could reach it. `doctor` now reports a `channel-workspace` check for a
live channel whose bound workspace has no enabled project or no monitors. It fails when the channel
is bound to the diagnosed workspace and monitoring is not enabled there, or when one of that
workspace's active lead sessions has its channel bound elsewhere. It warns (`idle`) for an enabled
workspace with no monitors yet and for other projects' channels. Healthy channels add no check. A
lapsed lease or a dead writer is ignored, and ephemeral monitors are read from the store when the
daemon cannot answer. 005 §15 now says that `idle` also carries `Warning:` advisories.

Validated by `apps/cli/src/commands/channel-workspace.integration.test.ts`, against heartbeats
written by real `channel serve` processes.
