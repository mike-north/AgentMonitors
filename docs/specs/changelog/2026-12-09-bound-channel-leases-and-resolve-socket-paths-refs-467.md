## 2026-12-09 — Channel socket identity and bounded lease deadlines (002 §10.2, 005 §9, 006 §12) — Refs #467

Channel heartbeats store socket paths relative to the writer's working directory as absolute
paths. The reaper and `doctor` share native workspace and socket identity checks, including
symlinked parents of missing sockets. The reaper resolves each shared path once per scan.

Channel TTLs are capped at 90 seconds. The daemon measures an observed lease and its 40-second
grace on an elapsed-time clock, including when an accepted timestamp is ahead of the wall clock.
Current matching records supersede the previous deadline. When the records disappear, the last
observed deadline expires without renewal.
