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
command, and incoming-change monitors check every 30 seconds, API monitors every five minutes,
and schedule monitors without a cron or interval tick every minute. Source plugins can declare
`defaultPollMs`. An authored cadence takes precedence, and `verify` uses the same interval as
the runtime.
