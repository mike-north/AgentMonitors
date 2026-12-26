---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

The `normal`/`low` hook reminder now suggests `events ack` with `--event-ids <ids>`, to be filled in from the listing it asks for first. The old command acknowledged every unread event, including any that arrived after the agent listed them. `monitor explain` suggests the same scoped command.
