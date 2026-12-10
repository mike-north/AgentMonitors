---
'@agentmonitors/core': minor
'@agentmonitors/cli': patch
'@agentmonitors/source-api-poll': patch
'@agentmonitors/source-command-poll': patch
'@agentmonitors/source-file-fingerprint': patch
'@agentmonitors/source-incoming-changes': patch
'@agentmonitors/source-schedule': patch
---

Restore source-specific observation intervals for monitors without an authored cadence. File,
command, and incoming-change monitors check every 30 seconds. API polls, bare schedules, and
sources without a valid `defaultPollMs` use five minutes. Plugins can declare a finite, positive
default interval, which the runtime rounds up to whole milliseconds. An authored cadence takes
precedence, and `verify` uses the same interval as the runtime. `resolveMonitorCadence` retains its
single-argument signature. Call `resolveMonitorCadenceForSource` to include source metadata.

When `verify` attaches to a workspace daemon, it budgets for that daemon's effective monitor
interval and wake interval. The earlier conservative budget is the minimum default observe window.
