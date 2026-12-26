## 2026-12-22 — Hooks normalize the workspace path (005 §10.4, 006 §5.0) — Refs #877

`session start` and `session end` resolve the workspace path as `session open` and `hook deliver` do,
so a trailing slash or `.`/`..` segment no longer registers a session that receives no events.
`channel serve` normalizes its workspace too. Symlinked spellings stay distinct.
