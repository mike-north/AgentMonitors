## 2026-12-18 — `daemon once --force` (002 §10.1, 005 §9.1, Refs #801)

`daemon once --force` runs a forced tick (`RuntimeTickOptions.force`): every monitor is observed even
when its interval has not elapsed or its cron window has not opened, and each evaluated monitor's
held debounce batch is materialized on that tick instead of at its `dueAt`. The acquisition is still
recorded, so the next unforced tick waits a full interval (for cron, the current minute counts as
consumed). Rollup windows, throttle suppression, a dispatch in flight in another process, rejected configs and failing sources keep their existing
behavior. `daemon run` never forces.
