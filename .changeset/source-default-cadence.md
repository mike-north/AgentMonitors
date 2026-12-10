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
command, and incoming-change monitors check every 30 seconds. API polls and bare schedules use
five minutes, including with older plugins that omit `defaultPollMs`. Plugins can declare a finite,
positive default interval. Missing or invalid defaults use the compatibility interval for the
source. An authored cadence takes precedence, and `verify` uses the same interval as the runtime.
