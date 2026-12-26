---
'@agentmonitors/cli': minor
'@agentmonitors/core': minor
'@agentmonitors/source-command-poll': minor
---

`doctor` now fails a monitor whose latest observation errored and shows the error. A `command-poll` command that cannot run, times out or is ended by a signal is recorded as `errored` in history, so `monitor explain` reports it. A non-zero exit that still gives a result (`grep` with no match) is not a failure: `doctor` warns and `monitor explain` shows the exit status. A run cancelled by daemon shutdown records nothing. `monitors-directory` now counts monitor files that fail to parse.
