## 2026-12-03 — Doctor environment provenance (005 §15) — Refs #424

Doctor reports the resolved installation, data root, workspace pins, selected paths and available
process versions, with advisory findings and repairs for mismatched or temporary configuration.
The daemon supplies its startup database, version and path evidence when available. Doctor compares
that database with the current selection and checks hook and channel installation paths through
symlinks. Temporary path checks follow existing ancestors and cover the selected database even
with a durable root. PATH lookup skips directories, and shell launchers require concrete evidence
of a changed target or environment before prompting a repair.
