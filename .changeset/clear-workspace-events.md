---
'@agentmonitors/cli': patch
---

Fix `agentmonitors verify` counting matching events from other workspaces that share the same daemon database. Workspace-scoped event lookups include events from the requested workspace and global events.
