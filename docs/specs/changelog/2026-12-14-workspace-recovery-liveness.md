## 2026-12-14 — Preserve workspace recovery liveness (002 §10.2, 006 §4.1) — Refs #536

Expired launches with live owners report unavailability without another readiness wait. Default
restart commands retain default endpoint identities, and channel session lookup normalizes workspace
spellings. Focused tests cover launch admission, command parsing, and repeated session lookup.
