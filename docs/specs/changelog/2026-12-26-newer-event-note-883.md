## 2026-12-26 — A delivered event says when a newer one exists for its object (002 §9.5, 006 §4.2.1) — Closes #883

A settled `high` event is still delivered when a newer event exists for the same object, but it no
longer reads as the current state. Each event in a claim or settled-high preview carries `newerEvent`
(the newest event's id and a one-line summary) when it is not its object's latest in that session.
The hook, channel and text renderings show it before the monitor body. Which events are delivered and
claimed, and when, is unchanged.

Validated by `libs/core/src/runtime/newer-event-note.test.ts` and
`apps/cli/src/delivery-event-render.test.ts`.
