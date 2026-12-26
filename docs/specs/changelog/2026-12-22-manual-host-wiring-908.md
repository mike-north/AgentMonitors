## 2026-12-22 — Manual host wiring fails loudly (005 §9.2, §10.4–§10.5, §11.1, §12; 006 §5) — Closes #908

`daemon run --detach` now records its socket in `.claude/agentmonitors.local.md`, so `hook deliver`
reaches a daemon started by hand; a socket already recorded is kept, nothing is recorded under an
`AGENTMONITORS_SOCKET` or `AGENTMONITORS_DB` override, and `session start` no longer overwrites what
was written to the file while its daemon booted, nor turns monitoring back on if it was turned off meanwhile. `hook claim` with an unknown
session id exits 1 with `Session not found` instead of printing `null`, and a host session id is
answered with the AgentMon id to use. `session start` and `session end` report a missing or unreadable
stdin payload on stderr (stdout empty, exit 0) and document the payload in `--help`. `Session not
found` errors carry a hint pointing to `agentmonitors session list`, and every `hook` subcommand has a
description.

Validated by `apps/cli/src/commands/manual-host-wiring.integration.test.ts`.
