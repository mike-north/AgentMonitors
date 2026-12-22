## 2026-12-22 — Plugin missing-CLI hint names the `agentmonitors` package (006 §5.6) — Refs #836

The `SessionStart` hint and 006 §5.6 told users to install `@agentmonitors/cli`. Both packages
provide the `agentmonitors` binary, so installing it beside `agentmonitors` fails with `EEXIST`.
They now name `npm i -g agentmonitors`, the documented install.
