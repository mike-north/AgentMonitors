## 2026-12-22 — A monitor that cannot run is skipped and reported (002 §2, §2.5; 005 `daemon once`, `daemon status`) — Refs #902

An unknown `watch.type` no longer fails the whole tick. It is listed in `skippedMonitors`, as is every
monitor file the scan rejects. `daemon status` reports the running daemon's last tick when it failed,
skipped monitors or had errored observations.
