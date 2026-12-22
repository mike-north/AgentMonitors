## 2026-12-22 — Checking commands flag monitors that cannot work (004 §1; 005 §3, §4, §15) — Refs #837

- `scan` checks monitors the same way `validate` does, so an invalid source scope (for example an
  impossible cron expression) is listed in `errors` and exits 1.
- `validate` and `scan` given a single monitor folder check that monitor instead of reporting that
  none were found.
- A `file-fingerprint` monitor whose globs match no files gets a `validate` warning and an `idle`
  `Warning:` check in `doctor`. Neither changes the exit code.
- `init <name>`, `validate`, `scan` and `daemon once` print a stderr notice when the project is not
  enabled.

Validated by `apps/cli/src/commands/honest-checks.integration.test.ts` against the built CLI.
