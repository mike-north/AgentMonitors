---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Stop showing a partial diff when an object's first change and a later one arrive before a delivery. The delivery now carries no diff in that case, instead of one that leaves out the first change.
