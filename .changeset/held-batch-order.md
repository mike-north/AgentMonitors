---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Store a held high-urgency event before a newer event from the same monitor. On a monitor with an urgency range such as `normal..high` and no `notify`, a deleted and quickly recreated file is no longer recorded as deleted last.
