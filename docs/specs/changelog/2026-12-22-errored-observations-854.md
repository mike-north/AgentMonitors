## 2026-12-22 — Failing observations are reported (002 §10, §15, 003 §2, §11.5, 005 doctor) — Closes #854

First-run usability testing found `doctor` and `monitor explain` disagreeing with what a monitor was
doing. `doctor` now fails a monitor whose latest source call errored and shows the error. A source
may set `failure` on a result it still returns, and `command-poll` does so for a command that cannot
run or exits nonzero outside `exit-code`, so history records `errored` and `monitor explain` fails at
Observation. Event delivery is unchanged. This replaces the earlier `doctor` warning for a nonzero
exit with a failure. `monitors-directory` counts files that fail to parse.
