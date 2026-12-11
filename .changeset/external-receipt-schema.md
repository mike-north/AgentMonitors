---
'@agentmonitors/core': minor
---

Workspace database migration 4 adds storage for external event receipts and per-object sequence
high-water marks. Both tables and their unique indexes commit together with the migration record.
Existing workspace data is preserved, and source checkpoints remain independent of receipt storage.

External envelope identifiers now require well-formed Unicode so SQLite preserves receipt and
sequence keys exactly. Lone surrogates in an identifier return `invalid_envelope`.
