---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
'@agentmonitors/source-api-poll': patch
'@agentmonitors/source-command-poll': patch
'@agentmonitors/source-file-fingerprint': patch
'@agentmonitors/source-incoming-changes': patch
'@agentmonitors/source-schedule': patch
---

Use a top-level `cadence` block to configure an interval or cron for any source. Existing
`watch.interval` and legacy schedule settings continue to work. Monitors using the previous
implicit 30-second interval now default to five minutes. To retain 30-second checks, set
`cadence.interval: 30s`.

The runtime persists each acquisition attempt before reading the source. Failures and restarts
honor the same cadence as successful observations, and continuous watchers stop when their
definitions are removed.
