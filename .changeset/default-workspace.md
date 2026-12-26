---
'@agentmonitors/cli': minor
---

Commands run in a subdirectory of a project now act on that project: the workspace is the nearest directory that is enabled or holds `.claude/monitors`, up to the git root or your home directory; a marker above the current directory counts only if you own it. An explicit `--workspace` also selects that workspace's `.claude/monitors`. `daemon stop` refuses to stop a daemon that serves another workspace unless you pass `--socket`. `daemon once` and `daemon run` refuse a monitors directory that does not exist when run from a subdirectory. `daemon status`, `daemon stop` and `doctor` name the workspace the daemon serves and say when it is not yours. `init` reports events recorded before the project was enabled and how to read them.
