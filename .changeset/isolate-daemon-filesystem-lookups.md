---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

Isolate daemon monitor discovery, definition revalidation, and channel heartbeat path lookup so stalled filesystem access cannot block other workspace ticks or shutdown.
