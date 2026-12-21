## 2026-12-14 — Preserve cadence, monitor discovery progress, and channel bindings (002 §2.2, 006 §12.8, 008 §3.4) — Refs #775

An unchanged definition preserves an in-flight acquisition, and a refused start leaves the cadence clock intact. Monitor discovery streams progress and releases stalled children from live capacity. Directory and mount scopes bound repeated access while a child remains unreaped. Heartbeat reaping considers deferred candidates in the same sweep and grants a lease only from an eligible binding.
