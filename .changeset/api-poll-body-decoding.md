---
'@agentmonitors/core': minor
'@agentmonitors/source-api-poll': patch
'@agentmonitors/cli': patch
---

`api-poll` now decodes a response with its declared charset, ignores a byte-order mark, and detects changes between integers above 2^53, including distinct large collection ids. Core adds `parseJsonExactIntegers`. A collection keyed by a very large id now reports that id's exact digits in its object key.
