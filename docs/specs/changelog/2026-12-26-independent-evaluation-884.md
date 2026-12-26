## 2026-12-26 — A slow monitor no longer delays the others (002 §2.1, §2.6, §10.2) — Refs #884

A tick evaluated monitors one at a time, and the daemon slept only after the whole tick ended. Two
commands that hung until their timeout made a `* * * * *` monitor miss minutes, and a rollup could miss
its window for a day. A tick now evaluates up to eight monitors at once, and the daemon starts the next
tick while a slow one is still open. Held work that comes due during a monitor's own slow source call is
flushed on time. A missed cron minute is still not backfilled (§2.2).
