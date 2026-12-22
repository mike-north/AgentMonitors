## 2026-12-22 — An orphaned Codex lock leaves time to register (006 §11.8) — Refs #879

A session hook killed while holding the lifecycle lock left it behind. Each later `SessionStart`
waited for it twice and hit the hook deadline before registering, so resuming that session never
worked. Lock waits inside a hook deadline now end 500 ms before the work cutoff, and the advisory
host observation waits at most 100 ms. A lock held by a live hook still serializes lifecycle
mutations; only an orphaned lock, or a holder that outlasts the wait, degrades to best-effort
ordering. The lock is still never removed by a hook that does not own it.

Validated by `apps/cli/src/commands/codex-session-end-order.test.ts`.
