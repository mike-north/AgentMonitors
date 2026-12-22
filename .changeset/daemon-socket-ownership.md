---
'@agentmonitors/cli': patch
---

Restarting the daemon while the old one is finishing a slow observation no longer removes the new
daemon's socket, which left two daemons running on one workspace. A client that connects and sends
nothing no longer keeps a stopped daemon alive: connections are closed after a 1 second grace.
