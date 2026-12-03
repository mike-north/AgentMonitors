## 2026-11-28 — Shared polling JSON comparison (003 §4.2 and §11.3)

`api-poll` and `command-poll` use core's `canonicalizeJson` to compare parsed JSON.
Object key order is ignored recursively, and array order remains significant.

