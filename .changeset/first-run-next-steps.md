---
'@agentmonitors/cli': patch
'@agentmonitors/source-incoming-changes': minor
---

`validate`, `monitor test` and `doctor` warn when an incoming-changes monitor still has the
placeholder path or matches no tracked file. `init --host codex` prints numbered next steps and adds
a `.codex/hooks.json` it created to `.gitignore`; bare `init` mentions `--host codex`. The
incoming-changes source exports `hasIncomingChangesMatches`.
