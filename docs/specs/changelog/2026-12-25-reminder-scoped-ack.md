## 2026-12-25 — The hook reminder acknowledges only listed events (005 §12, 006 §5.1.1) — Closes #910

The hook's `normal`/`low` reminder suggested `events ack` without `--event-ids`, which also
acknowledged events of other urgency bands and events that arrived after the agent listed its work.
Both transports' reminders must now tell the recipient to list first and acknowledge only the ids it
handled. The hook command ends in an unquoted `<ids>` placeholder, so pasting it unedited is a shell
syntax error and acknowledges nothing. The `no-new-work` explanations in `monitor explain` and
`hook deliver --debug` suggest `--event-ids` too.

Validated by `apps/cli/src/commands/delivery-state.integration.test.ts`,
`apps/cli/src/hook-deliver-render.test.ts` and `libs/core/src/runtime/reminder-diagnosis.test.ts`.
