## 2026-12-10 — Restore source-specific observation defaults (001 §3.1, 002 §2.1, 003 §2.1, 005 §16) — Refs #764

Source plugins can declare a finite, positive default interval. File, command, and incoming-change monitors default to 30 seconds. API polls and bare schedules retain their five-minute intervals even when plugin metadata is missing or invalid. Other sources use 30 seconds as the fallback. Authored interval and cron settings take precedence. Acquisition, diagnostics, and verification resolve the same interval.
