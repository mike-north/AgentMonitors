---
'@agentmonitors/core': patch
---

A hook-state file that cannot be written no longer makes a claim disappear or stops the daemon from updating other sessions. The claim is returned as usual, and the failure is reported as a process warning.
