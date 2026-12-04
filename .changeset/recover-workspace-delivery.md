---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

Recover the workspace daemon from delivery hooks and channel polls after a mid-session crash.
If delivery remains unavailable, surface an advisory through the affected transport. A foreground
delivery hook also resumes a dormant session, including when no updates are ready.
