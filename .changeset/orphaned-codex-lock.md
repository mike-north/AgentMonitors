---
'@agentmonitors/cli': patch
---

A Codex session can register again after one of its hooks was killed while holding the session lock. Previously every later `SessionStart` ran out of time waiting for the leftover lock.
