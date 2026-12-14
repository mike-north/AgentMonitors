---
'@agentmonitors/core': minor
---

Add `RuntimeStore.externalEventReceiptStatus()` and `RuntimeStore.externalObjectSequence()` for
exact-workspace, read-only lookups. Both refuse corrupt stored rows. The sequence query returns a
validated `ExternalObjectSequenceRecord` from one SQLite snapshot.
The shared receipt decoder checks stored UTF-8 bytes and ULID fields before returning a record
or using it for acceptance.
