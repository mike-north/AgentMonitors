---
'@agentmonitors/core': minor
'@agentmonitors/cli': patch
---

`AgentMonitorRuntime` gains `close()`, which closes its workspace database, so one process can host a workspace and later let it go. The daemon now closes its database when it stops.
