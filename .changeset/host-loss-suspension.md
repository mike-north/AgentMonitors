---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

Suspend a session's ephemeral watches when its host process is gone, instead of reaping them after 30 minutes of inactivity. A resume of the same session re-arms the watches; a suspension that is never resumed expires after 7 days, and `session list` and `doctor` show the expiry. The inactivity reap is removed, so a live host that waits without hook activity keeps its watches. Sessions with unknown liveness are never suspended or retired automatically, and suspension applies only to host surfaces on a code-level verified list that is empty today. `AgentSessionStatus` gains `suspended`, `RuntimeStatus` gains `suspendedSessions`, `HostProcessEvidence` gains an optional `surface`, `HeldNotifyBarrier` gains `owner-suspended`, and the runtime gains a `hostLiveness` option. This is schema version 7. The `sessionDormancyMs` runtime option is removed.
