## 2026-12-22 — Size hook deliveries by what fits, not by the backlog (006 §5.5) — Refs #878

The hook transport tried every event count from the whole backlog down to zero. With about 2,000
pending high-urgency events this outlasted the Codex hook deadline before anything was reserved, so
no prompt delivered anything and the backlog never shrank. Sizing now counts up and stops at the
first event that does not fit. Each further event only lengthens the output (its block, and its id
in the acknowledge line), so the result and the delivered text are unchanged.

Validated by `apps/cli/src/hook-deliver-render.test.ts`.
