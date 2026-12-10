---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

Remove the legacy `agentmonitors inbox` command and core inbox APIs. Find your session ID with
`agentmonitors session list`, then use `agentmonitors events list --session <id> --unread` to review
pending deliveries and `agentmonitors events ack --session <id> --event-ids <ids>` to acknowledge
selected events.

Core consumers can import `RuntimeDb` for the return type of `createDb`. A schema upgrade drops the
legacy `inbox_items` table when a database opens and preserves runtime history and delivery state.
