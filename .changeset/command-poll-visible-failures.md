---
'@agentmonitors/cli': minor
'@agentmonitors/core': minor
'@agentmonitors/source-command-poll': minor
'@agentmonitors/source-api-poll': minor
'@agentmonitors/source-file-fingerprint': minor
'@agentmonitors/source-incoming-changes': minor
'@agentmonitors/source-schedule': minor
---

Failing `command-poll` commands are now visible. `monitor test` shows the exit status and output and exits non-zero when the command fails, `doctor` no longer passes a monitor whose command is failing, `validate` warns about shell syntax in the argv, and the default scaffold now runs `ls`, which works in any directory.
