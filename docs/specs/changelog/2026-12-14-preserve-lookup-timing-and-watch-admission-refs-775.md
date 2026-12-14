## 2026-12-14 — Preserve lookup timing and watch admission (Refs #775, 002 §2.2 and 008 §3.4)

Start lookup inactivity timers on the elapsed-time clock, independently of monitor scheduling. After arming, an established pull watcher can continue through edits that keep its source scope and effective cadence. Its next batch still checks the notify gate before committing.
