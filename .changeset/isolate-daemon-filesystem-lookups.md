---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

Isolate daemon monitor discovery, definition revalidation, and channel binding lookups in child processes. Progress keeps healthy discovery running, stalled children release their live slots, and a heartbeat sweep returns to deferred candidates before reaping. An unchanged rescan preserves a due observation, and cadence advances only on a source attempt.
