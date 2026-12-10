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

The runtime coordinates acquisition across processes and tracks a separate cadence for each
source scope a monitor selects. Pull-driven watchers stop when their target is edited or removed.
Plugins must declare `watchMode: 'pull'` to have their watcher driven by the runtime. Existing
plugins without the capability continue through their paced `observe()` method.
