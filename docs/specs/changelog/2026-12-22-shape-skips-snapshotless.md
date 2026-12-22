## 2026-12-22 — Source health signals bypass shaping and gates (002 §1.1.5, §1.1.6; 003 §2.3, §11.5) — Refs #891

Under `shape.render: rendered`, a command failure was rendered as `null` and net collapse hid the
output change before it. Under a `cel` gate, the failure event was dropped with an evaluation error
on every tick. `command-poll` now marks both health observations with the new optional `health` field,
and the runtime delivers an observation with that field unshaped. Other observations without a
snapshot, such as keyed-collection changes, are still shaped and gated.

Validated by `libs/core/src/runtime/shape-stage.test.ts`.
