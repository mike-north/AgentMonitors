---
'@agentmonitors/cli': patch
---

Deliver events to sessions whose `SessionStart` payload spells the workspace with a trailing slash or `.`/`..` segments: `session start`, `session end` and `channel serve` now normalize the path.
