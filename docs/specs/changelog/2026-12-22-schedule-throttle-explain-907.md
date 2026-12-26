## 2026-12-22 — Schedule and throttle explain their timing (001 §3; 002 §4.2, §10.7; 005 §2, §3, §6) — Refs #907

- `throttle` behavior is unchanged and now stated plainly: changes observed during the cooldown are
  discarded and no trailing event follows. Whether to add one remains open in #907.
- Discards are recorded on observation history rows, with no change to persisted notify state;
  `monitor explain` reports the count instead of saying a changed target has not changed.
- `monitor test` on a cron-scheduled `schedule` monitor reports the cron, timezone, next fire time
  and due state, and no observation when not due, unless `--ignore-schedule` is given.
- `init --type schedule` prints a `verify` command with `--timeout-ms` plus minute-cron advice, and
  the scaffold no longer hardcodes `watch.label`.

Validated by `libs/core/src/runtime/throttle-discard.test.ts`,
`libs/core/src/runtime/cron-forecast.test.ts`,
`apps/cli/src/commands/schedule-throttle.integration.test.ts` and
`apps/cli/src/commands/verify.integration.test.ts`.
