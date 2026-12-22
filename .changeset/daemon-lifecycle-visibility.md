---
'@agentmonitors/cli': minor
'@agentmonitors/core': minor
---

Make daemon lifecycle visible. Enabling a project now names a daemon still running for it on the
old socket, a monitor interval shorter than the daemon's poll is reported by `daemon run` and
`doctor` (`doctorReport` accepts `pollMs` and reports `pollLimit`), and `daemon stop` with nothing
running prints `No daemon running.` and exits 0.
