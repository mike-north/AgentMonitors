## 2026-12-22 — `doctor` raises no false alarm on a fresh install (005 §15) — Closes #841

The published `agentmonitors` launcher that runs the diagnosed `@agentmonitors/cli` no longer
produces `binary-wrapper`, whether found on `PATH` directly or through a shell launcher. With no
daemon running and no active lead session, a never-observed monitor is `idle` (pending first
observation) instead of failing; otherwise it still fails. Text output ends with a symbol legend, the
summary counts and one overall `Verdict:` line, and the delivery transports block labels its summary
`status:` instead of `verdict:`.
