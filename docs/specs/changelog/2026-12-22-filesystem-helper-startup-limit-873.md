## 2026-12-22 — Helper start-up is bounded apart from lookup inactivity (008 §3.4) — Refs #873

The daemon's filesystem helpers now report that they have started. The inactivity deadline for a
job on a new helper starts at that report, and start-up has its own 30-second limit. On a slow or
CPU-throttled host, helper start-up could use the whole one-second deadline, so no scan completed.
The report is sent only when the daemon asks for it, so an older daemon that forks an upgraded
helper file receives no message it would reject.
