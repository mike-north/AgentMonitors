## 2026-11-30 — Post-reservation deferral markers (006 §§5.2, 5.5) — Refs #720

Hook and channel delivery now use a fresh settled-high preview to decide whether to render the
deferral marker after every reservation. A reminder shows the marker if a competing lease releases
settled work before the recheck. If a concurrent reservation takes the remainder, the marker is omitted.

