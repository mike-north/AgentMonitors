## 2026-12-22 — Unknown keys warn; cron mistakes fail validation (001 §3, 003 §5, 004 §2.2, 005 §2-4, §15) — Closes #853

`validate`, `scan` and `doctor` now warn about unknown top-level and `watch` keys, with a
did-you-mean suggestion. A `schedule` monitor with neither a cron (`cadence.cron` or `watch.cron`)
nor an explicit interval (`cadence.interval` or `watch.interval`) is now invalid. Stored ephemeral
declarations are not re-checked against this rule (007 §4.6). A cron that
can never fire is invalid in `cadence.cron`, `watch.cron` and a rollup `window`.
`init <name> --enable-only` now fails instead of ignoring the flag.

Validated by `libs/core/src/schema/unknown-keys.test.ts` and
`apps/cli/src/commands/strict-frontmatter.integration.test.ts`.
