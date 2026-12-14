## 2026-12-10 — Preserve channel protection on binding timeout (006 §12.8) — Refs #467

A channel heartbeat remains eligible for idle-reap protection when a workspace or socket
lookup exceeds the scan budget. The daemon applies the usual lease and grace to that heartbeat
and checks the binding again on the next scan.
