## 2026-12-10 — Atomic external receipt acceptance (002 §2.6.1 and §15, 004 §2.15, Refs #600)

The runtime store accepts an external event in one writer transaction that commits its receipt,
object-sequence mark, and synchronous durable consequence. Matching replays recover the stored
receipt, conflicting reuses leave storage unchanged, and stale sequences skip work. Exact workspace
and event correlation identities remain distinct in storage. Nested acceptance can advance the
sequence and rolls back with its enclosing work.

Acceptance verifies a sequence mark against its receipt or a matching in-flight reservation.
Stored numeric values are checked before date conversion, and a matching replay verifies its
retained envelope fields.
