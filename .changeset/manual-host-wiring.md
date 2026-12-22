---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

Make wiring a host by hand fail loudly instead of silently:

- `daemon run --detach` records its socket in `.claude/agentmonitors.local.md`, so `hook deliver` finds it.
- `hook claim` with an unknown session id exits 1 with `Session not found` instead of printing `null`; `AgentMonitorRuntime.claimDelivery` throws the same error. A host session id is answered with the AgentMon id to use.
- `session start` and `session end` report a missing or unreadable stdin payload on stderr (stdout and exit code are unchanged), and their help shows the payload.
- `Session not found` errors point to `agentmonitors session list`, and every `hook` subcommand has a description.
