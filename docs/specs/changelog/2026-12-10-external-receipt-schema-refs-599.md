## 2026-12-10 — External receipt storage schema (002 §3.2 and §15, 004 §2.15, Refs #599)

Workspace schema migration 4 creates the external event receipt and per-object sequence tables and
their unique keys in one transaction. Existing workspace rows and source checkpoints survive the
upgrade. The envelope's receipt and sequence state has separate storage from `monitor_state`.
Receipt writes and queries remain target behavior.

Envelope admission requires well-formed Unicode in identifiers (002 §2.6) so receipt and sequence
keys retain their exact values in SQLite. Lone surrogates in scope and state retain their canonical
JSON encoding.
