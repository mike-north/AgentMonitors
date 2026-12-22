---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

`payload.transform` with `language: jq` now works in the CLI and the published core package. Before, every expression was rejected as malformed and the monitor never ran.
