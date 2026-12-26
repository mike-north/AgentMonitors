---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

Changes that wait for a `debounce` or `rollup` are now kept by `@agentmonitors/events`. The first open upgrades the database and keeps every held batch, its order and its deadline. When they are delivered does not change. Stop daemons of older versions before upgrading: an older process can no longer hold changes in the upgraded database.
