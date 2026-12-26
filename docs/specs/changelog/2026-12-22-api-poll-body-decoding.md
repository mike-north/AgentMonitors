## 2026-12-22 — api-poll honors charset and byte-order mark and keeps large integers exact (003 §4.2) — Refs #892

A change between neighbouring integers above 2^53 was missed, distinct large ids were reported as
duplicate collection keys, a byte-order mark failed every collection poll, and the declared charset
was ignored. A byte-order mark now decides, then valid UTF-8, then the declared charset. Core gains
`parseJsonExactIntegers` for comparison, used by `api-poll` and the structural JSON diff; an unchanged
body is not parsed for comparison. State from earlier versions is compared under the earlier decoding,
so only a content change is reported. `command-poll` change detection is not changed.

Validated by `plugins/source-api-poll/src/index.test.ts`,
`libs/core/src/observation/json-comparison.test.ts` and `libs/core/src/runtime/diff.test.ts`.
