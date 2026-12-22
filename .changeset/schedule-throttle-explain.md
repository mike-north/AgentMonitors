---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

Make schedule and throttle timing visible. `throttle` still discards changes observed during its
cooldown; `validate` now says so and `monitor explain` reports how many were discarded.
`monitor test` on a cron-scheduled monitor shows the next fire time and reports no observation when
it is not due. `init --type schedule` prints a `verify` command that runs and no longer hardcodes a
label. Core adds `forecastCronCadence` and `NotifyRuntimeState.throttleDiscarded`.
