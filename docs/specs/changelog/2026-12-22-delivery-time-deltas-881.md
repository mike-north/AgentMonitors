## 2026-12-22 — Delivered deltas are computed at delivery (002 §1.1.2, §1.1.7) — Refs #881

A delta was fixed when its event was stored, against a cursor that moves only at a claim. Several
pending changes to one object therefore all spanned from the same point, and a change claimed while
the next was settling was shown again. Each surfaced event now spans from the cursor or from the
earlier event of the same object in the same delivery, so `incremental` shows single steps and a
revert is shown as a revert. An event the cursor has already passed is no longer diffed backwards
from it. A claim stores the deltas it rendered, and a reservation carries them to its commit.
One statement reads the cursors for all pending objects, so a preview's statement count does not grow
with the backlog.

Validated by `libs/core/src/runtime/delivery-diff-span.test.ts` and
`libs/core/src/runtime/large-backlog.test.ts`.
