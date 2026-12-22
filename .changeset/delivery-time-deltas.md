---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Compute each delivered diff from what the session was last shown, so a delivery never repeats a change the session has already seen, `incremental` monitors show each single step, and a revert is shown as a revert.
