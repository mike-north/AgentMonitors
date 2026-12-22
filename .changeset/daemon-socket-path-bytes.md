---
'@agentmonitors/cli': patch
---

The daemon now starts under non-ASCII directories whose socket path is over 100 bytes, using the
short fallback path under `/tmp`. If a daemon from an earlier release runs at a non-ASCII path of 100
characters or fewer but over 100 bytes, stop it before you upgrade. An empty `XDG_DATA_HOME` is treated as unset, so state goes to `~/.local/share` instead of
the current directory. State already written under a relative path is not moved.
