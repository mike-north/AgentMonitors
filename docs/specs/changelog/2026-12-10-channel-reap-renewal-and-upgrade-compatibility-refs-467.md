## 2026-12-10 — Channel reap renewal and upgrade compatibility (002 §10.2, 005 §9.2 and §10.5, 006 §12) — Refs #467

First observations of potentially live channels and subsequent heartbeat refreshes grant the
capped lease and 40 seconds of grace on the daemon's elapsed-time clock. A wall-clock step can
neither shorten granted protection nor cause cleanup to remove a live writer's heartbeat.
After heartbeat removal, the daemon waits for both the idle interval and the observed protection
deadline.

The reaper accepts a workspace match for older channel records that supply a relative socket
without the writer's working directory. It compares identical path spellings directly and resolves
aliases asynchronously, checking the socket before resolving workspace aliases.
