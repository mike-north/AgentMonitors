## 2026-12-22 — Failing observations are reported (002 §10, §15, 003 §2, §11.5, 005 doctor) — Closes #854

First-run usability testing found `doctor` and `monitor explain` disagreeing with what a monitor was
doing. `doctor` now fails a monitor whose latest source call errored and shows the error. A source
may set `failure` on a result it still returns, and `command-poll` does so for a command that cannot
run, times out or is ended by a signal, so history records `errored` and `monitor explain` fails at
Observation. Any other nonzero exit is a usable result: its history row keeps `exitCode`, which
`monitor explain` shows, and `doctor` warns. A run cancelled by daemon shutdown records nothing.
`monitors-directory` counts files that fail to parse.
