---
'@agentmonitors/cli': minor
---

Stop looking for daemons from release 0.8.0 or earlier at the shared `/tmp/agentmonitors-<hash>.sock` path, which was used only when the normal socket path was too long. If a daemon from one of those releases is still running, stop it before you upgrade, so that two daemons don't use the same database.
