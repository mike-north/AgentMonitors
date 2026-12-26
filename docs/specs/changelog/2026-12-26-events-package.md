## 2026-12-26 — Specify the standalone events package (009) — Refs #481

Adds [009](../009-events-package.md), the contract for `@agentmonitors/events`: a durable local event log
that hands each event to named reactions. It knows nothing about hosts, sources, monitors or workflows.
Core does not use it yet. [009 §8](../009-events-package.md) and roadmap G25 describe the adoption.

Validated by `libs/events/src/events.test.ts` and `libs/events/src/crash.test.ts`.
