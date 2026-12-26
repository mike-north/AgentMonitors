## 2026-12-22 — A copied workspace gets its own daemon (002 §10.2) — Refs #875

`.claude/agentmonitors.local.md` records which workspace its derived `socket`/`db` paths belong to,
and a copy in another directory ignores them. Each of the two is judged on its own: a hand-written
one stays in force. Files without the record are trusted.
