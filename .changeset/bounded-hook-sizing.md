---
'@agentmonitors/cli': patch
---

Hooks deliver promptly when thousands of events are pending. Previously a large backlog could push a Codex hook past its deadline on every prompt, so nothing was delivered.
