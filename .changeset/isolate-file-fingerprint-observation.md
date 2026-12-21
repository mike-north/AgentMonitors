---
'@agentmonitors/cli': patch
---

The daemon runs file-fingerprint observations in killable helper processes with a 10-second deadline. A monitor whose globs reach a hung mount or a FIFO with no writer now records an errored observation and keeps its previous baseline, instead of delaying other workspaces or keeping the daemon from exiting.
