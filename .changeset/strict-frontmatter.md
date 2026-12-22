---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

`validate`, `scan` and `doctor` now warn about unknown or misspelled frontmatter and `watch` keys. A `schedule` monitor without a cron expression is now rejected, including one that only sets an interval; add `cadence: { cron: "..." }`. A cron expression that can never fire is rejected. `init <name> --enable-only` now exits non-zero.
