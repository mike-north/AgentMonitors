## 2026-12-10 — Workspace command journal and legacy reconciliation (002 §3.2, 004 §3.5.1a, 008 §4.2, Refs #765)

Migration 3 adds the command journal to the workspace database. New admissions use a separate
FULL-synchronous connection. A restart sweep reconciles the workspace journal and the legacy
sidecar at the configured path, retiring each life in its own store and retaining the legacy file.
The sweep reads the workspace only once through a sidecar alias, retains duplicate lives in
distinct journals, and records an incomplete receipt when a sidecar presents journal views.
