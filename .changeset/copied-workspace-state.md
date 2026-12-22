---
'@agentmonitors/cli': patch
---

Give a copied workspace its own daemon and database instead of reusing the paths saved by the original. A copy made from a state file written by an earlier version still shares them; delete its `.claude/agentmonitors.local.md` and run `agentmonitors init --enable-only`.
