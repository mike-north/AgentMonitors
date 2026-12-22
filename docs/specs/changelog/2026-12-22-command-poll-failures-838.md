## 2026-12-22 — Failing command-poll commands are visible (003 §2.9, §11.5, 005 §2, §3, monitor test, doctor) — Closes #838

First-run usability testing found that a `command-poll` command that fails passed `monitor test`,
`validate` and `doctor` silently. Sources may now return an execution report and describe the health
of their latest observation. `monitor test` shows the exit status and output excerpts and fails on a
failed run, `doctor` fails for a command that cannot run and warns for a nonzero exit, `validate`
warns about shell syntax in the argv, and the default scaffold command is now `ls`. Delivery
semantics are unchanged: a nonzero exit is still a result. A nonzero exit only warns in `doctor`
because some commands use it on purpose.
