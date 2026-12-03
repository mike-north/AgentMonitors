## 2026-12-03 — Channel binding identity and stale-heartbeat grace (002, 005 §9, 006 §12.8) — Refs #467

Heartbeat binding comparisons resolve existing workspace and socket symlinks, falling back to
absolute normalized spellings on failure. A session with a matching channel heartbeat is reaped only
after that heartbeat has been stale for the channel lease plus one refresh period, whatever the reap
interval; every positive interval is accepted and zero continues to disable reaping.
