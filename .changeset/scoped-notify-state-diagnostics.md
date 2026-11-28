---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Report malformed persisted notify state with its monitor and workspace. `doctor` keeps reporting valid held batches alongside the diagnostic, and `monitor explain` reports a failure at the notify stage. The stored state stays intact. Event tag filters require exact membership in a valid JSON string array.
