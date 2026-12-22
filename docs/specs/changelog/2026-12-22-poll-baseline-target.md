## 2026-12-22 — A poll baseline belongs to one URL or command (003 §4.5, §11.4) — Refs #890

Editing a monitor's URL or command compared the new target's first response with the old target's
and reported a change. `api-poll` and `command-poll` now record a digest of the target in their
state and take a new baseline silently when it differs. State without a digest is compared as before.

Some existing tests changed a command's argv to stand for changed output. They now keep the argv
constant and change what it prints.

Validated by `plugins/source-api-poll/src/index.test.ts` and
`plugins/source-command-poll/src/index.test.ts`.
