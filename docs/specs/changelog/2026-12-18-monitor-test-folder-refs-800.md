## 2026-12-18 — `monitor test` accepts a monitor's folder (005 §6) — Refs #800

`agentmonitors monitor test <path>` now accepts a monitor's folder as well as its `MONITOR.md` file. When the path is a directory that directly contains `MONITOR.md`, that file is tested. A directory with no `MONITOR.md` of its own still exits 1 with the redirect to `agentmonitors validate`.
