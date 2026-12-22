## 2026-12-22 — A stopping daemon leaves its successor's socket alone (002 §10.2) — Refs #871

A daemon removes its socket only as it closes the server, and only while the path still names the
file it bound. It no longer unlinks the path again when the process finishes. Connections get 1
second to receive replies in flight and are then destroyed, so a silent client cannot keep a stopped
daemon alive.
