---
'@agentmonitors/cli': patch
'@agentmonitors/core': minor
---

A change made right after `agentmonitors session start` is now delivered. The command waits up to
5 seconds for each monitor's first baseline, and says on stderr which monitors are still pending or
failed their first observation. Its stdout and exit status are unchanged.
`AgentMonitorRuntime.pendingBaselines()` reports the same state to library users.
