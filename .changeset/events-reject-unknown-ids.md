---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

`events list` and `events ack` now fail for an unknown session id, and `events ack` fails, acknowledging nothing, when `--event-ids` names events that are not the session's. `events ack` reports how many events it acknowledged, and `acknowledgeSession` returns that count.
