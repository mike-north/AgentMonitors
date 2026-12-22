---
'@agentmonitors/cli': minor
---

Stop probing for daemons from release 0.8.0 or earlier at the shared `/tmp/agentmonitors-<hash>.sock` path, which was used only when the normal socket path was too long. If a daemon from one of those releases is still running, stop it before you upgrade, so that two daemons don't use the same database. If you already upgraded, run `agentmonitors daemon stop --socket /tmp/agentmonitors-<hash>.sock` with the path of the socket file in `/tmp`.
