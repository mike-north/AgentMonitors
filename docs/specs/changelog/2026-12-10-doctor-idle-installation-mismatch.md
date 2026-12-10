## 2026-12-10 — Doctor installation mismatches during idle delivery (005 §15) — Refs #424

A relevant hook or channel heartbeat with an installation mismatch fails its transport check and
makes `doctor` exit 1, including when the delivery verdict is idle.
