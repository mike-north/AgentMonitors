## 2026-12-26 — Keep held batches in the events package (002, 004, 005, 007, 009) — Refs #481

[002 §4.7](../002-runtime-delivery.md) stores each observation that waits for a debounce or a rollup as an
event of [009](../009-events-package.md), and [002 §3.2](../002-runtime-delivery.md) adds migration 12,
which moves held batches there. What is held, when it goes out, policy edits, retirement and diagnostics are
unchanged. What changes:

- `monitor_state.notify_state` no longer contains `pendingDebounce` or `pendingRollup`.
- An older process that is still running cannot hold observations in an upgraded database,
  or retire an ephemeral monitor that holds some.

[009 §5](../009-events-package.md) adds `settle`.

Validated by `libs/core/src/storage/held-migration.test.ts`, `libs/core/src/runtime/held-batches.test.ts`,
core's notify suites, and `apps/cli/src/commands/daemon-ingress-kill-fault.integration.test.ts`, which
interrupts every write of accepting and releasing a batch.
