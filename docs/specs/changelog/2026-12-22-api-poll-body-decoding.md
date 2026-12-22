## 2026-12-22 — api-poll honors charset and byte-order mark and keeps large integers exact (003 §4.2) — Refs #892

A change between neighbouring integers above 2^53 was missed, distinct large ids were reported as
duplicate collection keys, a byte-order mark failed every collection poll, and the declared charset
was ignored. Core gains `parseJsonExactIntegers` for comparison, used by `api-poll` and the
structural JSON diff. State from earlier versions is compared so that correct decoding alone is not
reported as a change. `command-poll` change detection is not changed.

Validated by `plugins/source-api-poll/src/index.test.ts`,
`libs/core/src/observation/json-comparison.test.ts` and `libs/core/src/runtime/diff.test.ts`.
