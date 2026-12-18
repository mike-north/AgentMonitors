---
'@agentmonitors/cli': minor
---

Consume events without a resident daemon: `session open|close|list` and `events list|ack` use the workspace's persisted store when no daemon accepts the connection, so a timer running `daemon once` can list and acknowledge its own session's events. Each command also accepts `--workspace`. These commands now succeed with no daemon running, so scripts that used them to check for a daemon should use `agentmonitors daemon status` instead.
