---
'@agentmonitors/cli': minor
'@agentmonitors/core': minor
'@agentmonitors/source-command-poll': minor
---

`doctor` now fails a monitor whose latest observation errored and shows the error. A `command-poll` command that cannot run, or exits non-zero outside the `exit-code` strategy, is recorded as `errored` in history, so `monitor explain` reports it. A command that exits non-zero on purpose should use `exit-code` or exit 0. `monitors-directory` now counts monitor files that fail to parse.
