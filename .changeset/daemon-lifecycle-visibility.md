---
'@agentmonitors/cli': minor
'@agentmonitors/core': minor
---

Make daemon lifecycle visible. Enabling a project now names a daemon still running for it on the
old socket (`daemon run` refuses when it has the same database open), a monitor interval the
daemon's poll cannot meet is reported by `daemon run` and
`doctor` (`doctorReport` accepts `pollMs` and reports `pollLimit`), and `daemon stop` with nothing
running prints `No daemon running.` and exits 0.
