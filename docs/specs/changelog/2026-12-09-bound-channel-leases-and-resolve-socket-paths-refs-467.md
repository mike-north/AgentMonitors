## 2026-12-09 — Channel socket identity and bounded lease deadlines (002 §10.2, 005 §9, 006 §12) — Refs #467

Channel heartbeats store socket paths relative to the writer's working directory as absolute
paths. Native workspace and socket identity checks include symlinked parents of missing sockets.
The reaper reuses each path lookup within a scan.

Channel TTLs are capped at 90 seconds. The daemon measures an observed lease and its 40-second
grace on an elapsed-time clock. A shorter replacement preserves outstanding protection. When
the records disappear, the daemon waits for the idle interval and the last protection deadline.
