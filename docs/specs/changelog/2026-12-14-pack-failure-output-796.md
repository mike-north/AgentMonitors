## 2026-12-14 — Surface packing failure output (issue #796, 004 §2.7)

The shared packing helper now emits both captured streams before reporting a failed command, and identifies the JavaScript entrypoint in that command. Its tests cover stdout-only and combined output failures.

The Windows failure was caused by a CRLF shebang in the checked-out launcher, which pnpm 11.29.1 rejects when packing. Git applies `text eol=lf` to `.cjs`, `.mjs`, and `.js` launchers under `bin/`. Validation checks the effective `text` and `eol` attributes and the first line of the indexed copy for each tracked published bin. It checks the first line of each generated bin present on disk and reports a named skip for each missing output.
