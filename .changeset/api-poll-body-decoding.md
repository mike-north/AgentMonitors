---
'@agentmonitors/core': minor
'@agentmonitors/source-api-poll': patch
'@agentmonitors/cli': patch
---

`api-poll` now honours UTF-8 and UTF-16 byte-order marks, decodes a response that is not valid UTF-8 with its declared charset, and detects changes between integers above 2^53, including distinct large collection ids. Core adds `parseJsonExactIntegers`. A collection keyed by a very large id now reports that id's exact digits in its object key.
