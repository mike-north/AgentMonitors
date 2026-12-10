---
'@agentmonitors/cli': patch
---

Keep refreshing channels attached across wall-clock steps and CLI upgrades. Preserve bounded
idle-reap protection after the heartbeat expires or is removed, and resolve binding aliases
without synchronous path lookups during reap checks. Verify the workspace before looking up
its socket, and bound the time spent resolving paths. A binding lookup timeout preserves
the heartbeat's eligibility for idle-reap protection. The reaper checks for heartbeat
writes made during binding resolution before deciding whether to stop.
