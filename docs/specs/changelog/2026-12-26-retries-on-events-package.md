## 2026-12-26 — Keep retained observations in the events package (002, 004, 005, 009) — Refs #481

[002 §15](../002-runtime-delivery.md) stores observations that could not be saved as events of
[009](../009-events-package.md), and [002 §3.2](../002-runtime-delivery.md) adds migration 11, which moves
waiting retries there in order. Drain order, attempt limits, delays, recipients, re-arm and skip keep
their meaning. What changes:

- Retry times are exact to the millisecond. They were rounded up to a whole second.
- A retry's id is a UUID. Waiting retries get a new id, and fresh attempts, at the upgrade.
- Only a monitor's oldest retained observation has attempts and a next attempt time.
- Re-arming keeps the last error.
- An older process that is still running cannot queue retries in an upgraded database.

[009 §5–§6](../009-events-package.md) adds `runKey`, `defer`, `pending`, `get` and exact retry delays.

Validated by `libs/core/src/storage/retry-migration.test.ts`, `libs/events/src/keys.test.ts`, core's retry
suites, and `apps/cli/src/commands/daemon-retry-kill-fault.integration.test.ts`, which interrupts every
write of a repair.
