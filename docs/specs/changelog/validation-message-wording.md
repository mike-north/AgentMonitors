## 2026-12-22 — Validation messages name YAML fields and locations (004 §2.2, 005 §3, §6) — Closes #842

Monitor validation messages now name fields by their YAML path (`watch.command`, not
`scope/command`), echo short non-credential values and give a one-line fix for type mismatches.
A YAML syntax error reports the file, line, column and parser reason, and a missing `watch` block
shows a minimal example. `validate` lists each invalid monitor's file path (`errors[].file` in
JSON; `errors[].filePath` is unchanged). `monitor test` prefixes a rejected watch config with
`Invalid watch config:`. Bare credential-shaped tokens are never echoed, `watch declare` roots
field names at `scope.`, and non-mapping frontmatter is named as such. Broken YAML parsed a second time in one process is no longer mistaken for
an empty frontmatter block.

Validated by `libs/core/src/schema/diagnostics.test.ts` and
`apps/cli/src/commands/validation-messages.integration.test.ts`.
