---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Stop a still-running older release from overwriting events committed by a newer one. CLI 0.9 through 0.11 (core 0.11 through 0.13) lose their SQLite locks after opening the workspace database. Once the database is upgraded, their writes, and those of any tool built with SQLite 3.49 or older, fail with a message to restart on the newer release. Stop older daemons before upgrading. `daemon once` also keeps its database locks when a monitor's globs match the database file.
