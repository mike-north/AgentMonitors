## 2026-12-10 — Fence monitor source starts and retire edited watchers (001 §3.1, 002 §2, 003 §2, 004 §3.4) — Refs #764

Source starts validate the live definition and claim the current target reservation across processes. Source scope edits retire the old watcher and allow the new target to acquire on its own clock. Continuous watchers explicitly opt into pull-driven acquisition. Legacy watchers use paced observation, and ticks release settled notification holds independently of watcher cadence. Legacy interval validation preserves source-owned fields.
