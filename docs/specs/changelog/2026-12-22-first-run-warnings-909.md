## 2026-12-22 — First-run warnings and next steps (003 §6.1, 005 §§2, 3, 15, 006 §11.8) — Refs #909

`validate`, `monitor test` and `doctor` warn when an `incoming-changes` monitor still has the
placeholder path or matches no tracked file. 003 §6.1 states the `paths` base, the accepted
`branch` forms and what an omitted `cwd` means. `init --host codex` ends with numbered next steps
and ignores a `.codex/hooks.json` it created unless Git already ignores it or a `!` rule un-ignores it; bare `init` names `--host codex`. Validated by
`apps/cli/src/commands/first-run.integration.test.ts` on the built CLI.
