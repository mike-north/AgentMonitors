---
'@agentmonitors/cli': patch
---

Register every session when several start at once: replace `.claude/agentmonitors.local.md` atomically, so another hook never reads a half-written file.
