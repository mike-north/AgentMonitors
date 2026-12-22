## 2026-12-22 — `events list` and `events ack` reject unknown ids (005 §11, 006 §4.3) — Closes #840

`events list --session <unknown>` printed `[]` and exited 0, and `events ack --event-ids <bogus>`
reported success. Both now exit 1: `Session not found: <id>` for a session id that names no AgentMon
session (host session ids are not accepted), and an error naming every `--event-ids` value that is
not one of the session's events, with nothing acknowledged; the error says to retry with the
remaining ids. An `--event-ids` value that names no id also exits 1, and re-acknowledging an event
keeps its original acknowledgement time. `events ack` reports how many events it
acknowledged. The `agentmon_ack` channel tool follows the same rules. `--help` names `--format text`
as the one-line-per-event view; format auto-detection is unchanged.

Validated by `apps/cli/src/commands/events-unknown-ids.integration.test.ts` and
`apps/cli/src/channel-ack.test.ts`.
