---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

The `normal`/`low` hook reminder now suggests `events ack` with `--event-ids <ids>`, to be filled in from the listing it asks for first. The old command also acknowledged unread events of other urgency bands and any that arrived after the agent listed them. `monitor explain` and `hook deliver --debug` now suggest `--event-ids` too.
