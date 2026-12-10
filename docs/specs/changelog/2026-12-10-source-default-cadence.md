## 2026-12-10 — Restore source-specific observation defaults (001 §3.1, 002 §2.1, 003 §2.1, 005 §16) — Refs #764

Source plugins can declare a default interval. File, command, and incoming-change monitors default to 30 seconds, API polls to five minutes, and schedule monitors without a cron or interval to one minute. Authored interval and cron settings take precedence. Acquisition, diagnostics, and verification resolve the same interval.
