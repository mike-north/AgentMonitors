---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Report malformed persisted notify state with its monitor and workspace. `doctor` keeps reporting valid held batches alongside the diagnostic, and `monitor explain` reports a failure at the notify stage. The stored state stays intact. Event tag filters require exact membership in a valid JSON string array.

Isolate malformed notify state to its owner during inactivity retirement. Delivery can claim valid siblings when an event has malformed tags, and `doctor` reports the affected event in its workspace diagnostics.

Report malformed tags on individual history results and acknowledge unread projections independently of tag decoding. Preserve the chosen event set when committing a reservation. Keep persisted history visible in `monitor explain` and continue sibling work when a later notify read encounters corruption.

Drain eligible outbox retries before refusing malformed notify state. Validate held observations and their captured monitor before replacing a batch with a retirement receipt.

Scope delivery projection diagnostics to events and recipients in the requested workspace or global scope.
