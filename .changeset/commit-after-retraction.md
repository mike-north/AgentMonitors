---
'@agentmonitors/core': patch
---

Committing a delivery no longer fails when one of its events was retracted while it was in flight, so the other events are not delivered a second time.
