---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

Changes that could not be saved and wait for a retry are now kept by `@agentmonitors/events`. The first open upgrades the database and keeps every waiting retry in order. Each gets a new id, and a retry that had stopped is tried again. Stop daemons of older versions before upgrading: an older process can no longer queue retries in the upgraded database.

Retry times are now exact instead of rounded up to a second, and `monitor retry rearm` keeps the last error. In `@agentmonitors/core`, `RuntimeStore.attemptMaterializationRetry` replaces `completeMaterializationRetry`, `markMaterializationRetryFailed` and `rearmMaterializationRetry`, and a `dueAt` query returns only each monitor's oldest retry.
