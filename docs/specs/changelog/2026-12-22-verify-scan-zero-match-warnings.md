## 2026-12-22 — `verify` and `scan` warn about monitors that match nothing (issue #905)

- [005 §4](../005-cli-reference.md#4-scan--discover-and-summarise-monitors): `scan` reports the
  same per-monitor warnings as `validate`, through one shared helper, in every format.
- [005 §16](../005-cli-reference.md#16-verify--prove-a-monitor-delivers-end-to-end): when a
  monitor's globs match no existing file, `verify` still runs, prints a `Warning:` before the verdict
  and carries it in the JSON `warnings` array.
- [004 §3.5](../004-validation-testing.md#35-cli-behavior): coverage rows for both.
