## 2026-12-22 — `doctor` verdicts and hints match what it found (005 §15) — Closes #906

The verdict says `Review the warnings above.` only when a check is `warn`, and names the monitors
that may never fire (zero-match globs, shell-syntax argv, a source problem such as a failing
command). Advisory `Warning:` checks are now `warn` instead of `idle`, with the same exit code. A
project that is not enabled gets no promise of automatic daemon start. Missing Codex hooks in a
workspace that shows Codex use are a `warn` naming `agentmonitors init --host codex`. `last-observed`
and the source-health hint date an errored run by that run.

Validated by `apps/cli/src/commands/doctor-verdicts.integration.test.ts`.
