---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Scope reminder diagnostics to the requested workspace while retaining global events.
Explain and doctor require live workspace confirmation and request a daemon restart when it is
unavailable. If the initial request is sent and the selected daemon does not reply, both commands
exit with a connection error. Hook debug reports workspace and global events without delaying
delivery output.
