---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Keep attempting the pending materialization retries of a cancelled or reaped ephemeral monitor. Before, they were never attempted again and `monitor retry` refused them, so `doctor` failed permanently. The events they produce are recorded but delivered to no session, and a retry that keeps failing becomes terminal, so `agentmonitors monitor retry rearm|skip` can clear it.
