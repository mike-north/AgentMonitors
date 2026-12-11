---
'@agentmonitors/core': minor
---

Add `RuntimeStore.withExternalEventReceipt()` and its public types. It commits an external event's
receipt, object-sequence mark, and synchronous durable work together. Replays return the stored
receipt, conflicting identities leave storage unchanged, and stale sequences skip durable work.
Sequence marks must agree with their associated receipt or a live enclosing reservation. Receipt
reads reject invalid SQLite numeric values, and matching replays verify the stored envelope fields.
