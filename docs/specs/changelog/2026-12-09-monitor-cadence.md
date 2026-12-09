## 2026-12-09 — Configure observation cadence per monitor (001 §3.1, 002 §2, 003 §5) — Refs #764

Every source accepts monitor-owned interval or cron cadence. A shared 5-minute default applies when neither is set. Existing explicit intervals and schedule triggers retain their meaning; schedule remains a tick source. Validation checks cron and timezone, and the runtime retains per-monitor scheduling and scheduling-error isolation.
