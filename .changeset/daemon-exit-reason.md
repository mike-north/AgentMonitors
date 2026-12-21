---
'@agentmonitors/cli': patch
---

`daemon run` logs why and when it stops (idle reap, signal or `daemon stop`), so an idle reap no longer ends the daemon log silently.
