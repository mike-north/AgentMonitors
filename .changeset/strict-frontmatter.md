---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

`validate`, `scan` and `doctor` now warn about unknown or misspelled frontmatter and `watch` keys. A `schedule` monitor with neither a cron expression nor an explicit interval is now rejected; add `cadence: { cron: "..." }` or `cadence: { interval: "..." }`. A cron expression that can never fire is rejected. `init <name> --enable-only` now exits non-zero.
