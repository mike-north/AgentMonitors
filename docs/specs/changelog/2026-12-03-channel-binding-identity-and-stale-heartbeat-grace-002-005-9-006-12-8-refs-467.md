## 2026-12-03 — Channel binding identity and stale-heartbeat grace (002, 005 §9, 006 §12.8) — Refs #467

Heartbeat binding comparisons resolve existing workspace and socket symlinks, falling back to
absolute normalized spellings on failure. A matching channel can keep the daemon running after
all sessions close. The daemon waits for the idle interval and any channel protection deadline,
including 40 seconds of grace after the capped channel lease. `--reap-after-ms` accepts whole
milliseconds from 0 through 2,147,483,647 inclusive. Zero disables idle reaping.
