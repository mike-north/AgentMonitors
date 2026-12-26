---
'@agentmonitors/cli': patch
---

A daemon started with a numeric `--socket` port now listens on loopback only instead of every network interface, and an empty socket value is no longer read as port 0.
