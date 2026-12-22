## 2026-12-22 — file-fingerprint skips entries it cannot read as a file (003 §3.2, §3.3) — Refs #870

One dangling symlink, socket or non-UTF-8 filename in a watched glob failed every observation, so
no other change was reported. Only regular files are now sampled. A tracked path that stops being
one is reported as `deleted`, including a file replaced by a directory, which was `descoped`.
Permission errors still fail the observation and never produce `deleted`.

Validated by `plugins/source-file-fingerprint/src/index.test.ts`.
