---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

A monitor with an unknown source is now skipped instead of stopping every monitor in the workspace. `daemon once` lists every monitor file the tick drops, with its reason, and `daemon status` reports when the last tick failed or skipped monitors.
