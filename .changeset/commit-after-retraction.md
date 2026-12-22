---
'@agentmonitors/core': patch
---

Committing a delivery no longer fails when one of its events was retracted while it was in flight, so the other events are not delivered a second time. If the retracted event was the only one shown for its object, the older events for that object are delivered next.
