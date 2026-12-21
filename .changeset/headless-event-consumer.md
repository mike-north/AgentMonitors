---
'@agentmonitors/cli': minor
---

Consume events without a resident daemon: `session open|close|list` and `events list|ack` use the workspace's persisted store when no daemon accepts the connection, so a timer running `daemon once` can list its own session's events and acknowledge them by id (`events ack --event-ids`; a bare ack still needs the daemon). Each command also accepts `--workspace`. These commands now succeed with no daemon running, so scripts that used them to check for a daemon should use `agentmonitors daemon status` instead.
