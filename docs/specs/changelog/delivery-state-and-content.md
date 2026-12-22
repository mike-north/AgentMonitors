## 2026-12-22 — Bulk ack, `--debug` diagnosis and high-urgency content (002 §7, §9.1, 003, 005 §11, 006) — Closes #856

`events ack` without `--event-ids` skipped net-suppressed and Interpret-suppressed rows that
`events list --unread` still showed. It now acknowledges every unacknowledged row except those
held by an active reservation. `hook deliver --debug` no longer reports the band it just emitted as
held for having no new work. A `high`-urgency `command-poll` or `api-poll` delivery with no diff now
carries the new value (`DeliveryEventSummary.currentValue`), rendered with each line prefixed `| ` and bounded to 800 characters. `currentValue` is capped at
4096 code units (`currentValueTruncated`), and 003 warns against `high` monitors on output that
carries credentials.

Validated by `libs/core/src/runtime/net-per-recipient.test.ts`,
`libs/core/src/runtime/high-urgency-value.test.ts` and
`apps/cli/src/commands/delivery-state.integration.test.ts`.
