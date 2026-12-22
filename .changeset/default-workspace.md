---
'@agentmonitors/cli': minor
---

Commands run in a subdirectory of a project now act on that project: the workspace is the nearest directory that is enabled or holds `.claude/monitors`, up to the git root. `daemon status`, `daemon stop` and `doctor` name the workspace the daemon serves and say when it is not yours. `init` reports events recorded before the project was enabled and how to read them.
