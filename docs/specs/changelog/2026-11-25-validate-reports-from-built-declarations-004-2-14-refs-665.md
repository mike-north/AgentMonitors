## 2026-11-25 — Validate reports from built declarations (004 §2.14) — Refs #665

API report checks depend on their own build as well as upstream builds and run only API
Extractor. The report configuration disables declaration rollups; build remains the sole
owner of published declarations and never updates checked-in reports. Workspace checks can
run concurrently. Explicit regeneration uses the same report configuration with `--local`.
