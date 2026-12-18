---
'@agentmonitors/cli': minor
---

Consume events without a resident daemon: `session open|close|list` and `events list|ack` fall back to the workspace's persisted store when no daemon accepts the connection, so a timer running `daemon once` can list and acknowledge its own session's events. Each command also accepts `--workspace`.
