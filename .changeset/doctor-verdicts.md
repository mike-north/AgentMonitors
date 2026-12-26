---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

`doctor` verdicts and hints match what it found. The verdict mentions warnings only when a check warns, and names monitors that may never fire. Advisory `Warning:` checks have status `warn` (previously `idle`; the exit code is unchanged). Projects that are not enabled are told to enable monitoring first instead of being promised an automatic daemon start. Missing Codex hooks in a workspace that uses Codex are a warning that names `agentmonitors init --host codex`. `last-observed` shows the time of an errored run.
