---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

Add `daemon once --force` for testing monitors without waiting: it observes monitors that are not yet due and releases held debounce batches on the same tick. `AgentMonitorRuntime.tick()` accepts a new optional `RuntimeTickOptions` argument with `force`.
