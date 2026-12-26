## 2026-12-26 — Move the pacing rules into the events package (009, 002) — Refs #481

[009 §4.3](../009-events-package.md) specifies pacing as a ready-made step, `pace`, and as the plain function
`advancePace`. Core's `dispatchNotify` ([002 §4](../002-runtime-delivery.md)) now calls `advancePace`. Outcomes
and the stored format are unchanged, including that throttle drops changes during its cooldown (#907 stays
open). Held batches still live in `monitor_state.notify_state`; roadmap G25 covers moving them.

Validated by `libs/events/src/pace.test.ts` and core's existing pacing suites, which pass unedited.
