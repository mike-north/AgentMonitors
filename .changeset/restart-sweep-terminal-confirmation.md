---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

The daemon's restart sweep no longer reports a SIGKILLed leftover command as failed when the process simply had not run yet to act on the signal. It re-reads targets that still look running for up to 2 seconds before recording the outcome.
