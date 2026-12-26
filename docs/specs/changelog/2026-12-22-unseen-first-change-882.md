## 2026-12-22 — No delta from content the recipient never saw (002 §1.1.2) — Refs #882

Polling sources record their first state silently, so an object's first change seeds the recipient
cursor with its own content. A second change before the next delivery then produced a delta that
left out the first change. Until that first event is surfaced or acknowledged, a span that would
start from it now carries no delta: `diff_text` is stored empty and the shared delta is not used.
Carrying the source's baseline content into the cursor stays a target.

Validated by `libs/core/src/runtime/delivery-diff-span.test.ts`.
