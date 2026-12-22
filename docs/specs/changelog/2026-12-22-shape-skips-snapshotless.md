## 2026-12-22 — Observations with no snapshot bypass shaping and gates (002 §1.1.5, §1.1.6) — Refs #891

Under `shape.render: rendered`, a command failure was rendered as `null` and net collapse hid the
output change before it. Under a `cel` gate, the failure event was dropped with an evaluation error
on every tick. An observation with neither `snapshot` nor `snapshotText` is now delivered unshaped.

Validated by `libs/core/src/runtime/shape-stage.test.ts`.
