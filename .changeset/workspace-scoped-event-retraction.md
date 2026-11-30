---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Limit explicit-ID event retraction to the requesting workspace and global events when a workspace is supplied. Events in other workspaces are preserved and excluded from the removal count.
