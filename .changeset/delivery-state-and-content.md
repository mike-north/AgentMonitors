---
'@agentmonitors/core': minor
'@agentmonitors/cli': patch
---

`events ack` without `--event-ids` now clears every event `events list --unread` shows, including superseded ones.
`hook deliver --debug` no longer reports work it just delivered as held.
A high-urgency `command-poll` or `api-poll` delivery with no diff now includes the new value (`DeliveryEventSummary.currentValue`), capped at 4096 characters and rendered with each line prefixed `| `.
