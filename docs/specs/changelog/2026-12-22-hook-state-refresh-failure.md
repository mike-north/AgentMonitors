## 2026-12-22 — A failed hook-state refresh no longer fails committed work (002 §8) — Refs #888

A hook-state file that could not be written failed a claim after it had committed, so the event was
claimed but never returned, and every later daemon tick failed for all sessions. Refresh failures
after a commit are now isolated per session and reported as a process warning. Tests cover opening,
claiming, acknowledging and ticking with an unwritable hook-state path.
