## 2026-12-10 — Enforce monitor cadence at source acquisition (001 §3.1, 002 §2, 003 §5, 005 §16) — Refs #764

Top-level cadence leaves source scope attributes available to their plugins. Existing watch intervals and schedule metadata are accepted, including schedules with both legacy cron and interval. Admission is durable across process failures, uses the current clock, and paces continuous watcher pulls until the monitor is removed. Cron diagnostics report waiting for a matching minute, and verification budgets for cron use an explicit timeout.
