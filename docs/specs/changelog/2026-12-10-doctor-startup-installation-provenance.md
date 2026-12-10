## 2026-12-10 — Doctor checks startup installation provenance (005 §15, 006 §12) — Refs #424

Known daemon binary, data root, and database mismatches fail the workspace health check. Hook and
channel heartbeats capture the loaded entry's real path at startup. Older records remain readable.
Known transport installation and data root mismatches fail even when delivery is idle or another
route covers delivery.
