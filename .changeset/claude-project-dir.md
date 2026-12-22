---
'@agentmonitors/cli': patch
---

Keep delivering after a Claude Code agent changes directory: hooks now take the workspace from `CLAUDE_PROJECT_DIR` before the payload's `cwd`.
