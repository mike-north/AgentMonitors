## 2026-11-30 — Run serial daemon and build script tests on separate CI runners (004 §2.10) — Refs #731

The unconditional workspace, serial daemon, and build script jobs each have a 30-minute
timeout and run in parallel. Main's required `Check And Test` status now reports success
only when all three jobs succeed. Local `pnpm verify` keeps its sequential order.

