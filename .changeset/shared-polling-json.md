---
'@agentmonitors/core': minor
'@agentmonitors/source-api-poll': patch
'@agentmonitors/source-command-poll': patch
---

Export `canonicalizeJson` from core so API and command polling share one implementation for comparing parsed JSON. Object key order is ignored recursively, and array order remains significant.
