## 2026-11-28 — Host adapter and event wake permission (001 §3.8, 002 §11, 006 §11) — Refs #684

Frontmatter validation and revision-bound event permission are current. The shared path helper,
lifecycle map, and durable session binding are implemented; reservation decisions and transport
behavior remain target.
The session binding is all-or-none: same-workspace refresh preserves it, while explicit invalidation
or a workspace change without fresh verification clears it. The lifecycle map describes bookkeeping,
not advisory injection.

