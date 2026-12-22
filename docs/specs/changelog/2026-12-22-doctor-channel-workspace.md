## 2026-12-22 — `doctor` flags a channel bound to an unmonitored workspace (005 §15, 006 §12.4) — Closes #824

A channel server launched from `$HOME` binds the home-directory workspace. It connected and read as
healthy, but no monitor event could reach it. `doctor` now reports a `channel-workspace` check for a
live channel whose bound workspace has no enabled project or no monitors. It fails when the channel
is bound to the diagnosed workspace or belongs to one of its active lead sessions, and warns
(`idle`) otherwise. Healthy channels add no check.

Validated by `apps/cli/src/commands/channel-workspace.integration.test.ts`, against heartbeats
written by real `channel serve` processes.
