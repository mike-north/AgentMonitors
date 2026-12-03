## 2026-11-28 — Persisted notify-state and event-tag validation (002 §3 and §5, 005 §15)

Malformed notify state previously decoded as empty or entered the runtime unchecked. It now produces
a monitor and workspace diagnostic while keeping the row and sibling holds intact. Event tag
filters match whole elements of valid string arrays.

