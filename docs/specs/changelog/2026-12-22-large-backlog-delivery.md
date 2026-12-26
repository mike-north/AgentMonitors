## 2026-12-22 — Deliver and acknowledge very large backlogs (002 §3.2, §9) — Refs #880

Delivery, claim and acknowledgement queries bound one SQLite parameter per event id, so a session
with more pending events than SQLite allows could no longer claim or acknowledge. Each id list now
binds as one JSON parameter. Migration 10 indexes `session_event_state` by event and session, which
keeps the per-event lookups from scanning the table. A test delivers, acknowledges and retracts a
backlog past the limit.
