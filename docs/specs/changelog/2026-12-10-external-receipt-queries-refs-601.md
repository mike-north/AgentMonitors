## 2026-12-10 — Exact-workspace external receipt and sequence queries (002 §2.6.2 and §15, 004 §2.15, Refs #601)

The runtime store can read compact receipt status in an exact workspace and the sequence mark for
an exact workspace, monitor, source, and object. Reads reuse receipt validation and the writer's
mark-coherence rule. Sequence queries inspect the mark and its receipt in a single SQLite snapshot.
The shared decoder refuses malformed UTF-8 and invalid stored ULIDs before a receipt or mark is used.
