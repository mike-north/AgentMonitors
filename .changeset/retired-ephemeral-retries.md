---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Keep attempting the pending materialization retries of a cancelled or reaped ephemeral monitor. Before, they were never attempted again and `monitor retry` refused them, so `doctor` failed permanently. The events they produce are delivered to the declaring session, or only recorded if that session has ended or expired. A retry that keeps failing becomes terminal and is reported once, so `agentmonitors monitor retry rearm|skip` can clear it.
