---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

Suspend a session's ephemeral watches when its host process is gone, on verified host surfaces only. A resume of the same session re-arms the watches; a suspension that is never resumed expires after 7 days, and `session list` and `doctor` show the expiry. The verified-surface list is empty today, so no session is suspended yet, and every session whose liveness cannot be verified keeps the existing 30-minute inactivity retirement. `doctor` warns when a suspended session shows activity. `AgentSessionStatus` gains `suspended`, `RuntimeStatus` gains `suspendedSessions`, `HostProcessEvidence` gains an optional `surface`, `HeldNotifyBarrier` gains `owner-suspended`, and the runtime gains a `hostLiveness` option. This is schema version 7.
