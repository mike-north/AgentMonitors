---
'@agentmonitors/cli': patch
---

Register every session when several start at once: replace `.claude/agentmonitors.local.md` atomically where the directory and file ownership allow it, so another hook does not read a half-written file.
