## 2026-12-18 — Daemon logs why and when it stops (002 §10.2, Refs #808)

`daemon run` now logs a line when a stop is requested and another once it has stopped, each with an
ISO timestamp and the reason: an idle reap (naming the window, the `--reap-after-ms` value and that
dormant sessions do not count), `SIGINT`, `SIGTERM`, or an IPC stop request. Before this, an idle
reap ended the log after the last tick with no explanation.
