---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Resume a monitor whose daemon was killed while starting a poll, even when its process ID is in use again. This also recovers monitors that an earlier version left stopped.
