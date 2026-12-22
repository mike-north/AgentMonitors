---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

`doctor` and `monitor explain` no longer interfere with a running daemon tick when a monitor holds work under `notify`. `doctor` could make the tick's database writes fail with "This database connection is busy executing a query", and both commands could report a valid definition as rejected.
