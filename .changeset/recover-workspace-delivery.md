---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

Recover workspace delivery on the default socket and database verified for the session.
When recovery fails, show diagnostic and restart commands using the recorded endpoint.
Retry abandoned starts after backoff and deduplicate confirmed outage notices. An explicitly
closed session stays dormant until a fresh SessionStart.
