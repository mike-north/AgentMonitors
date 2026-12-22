## 2026-12-22 — Local state is replaced atomically (002 §10.2) — Refs #874

`.claude/agentmonitors.local.md` is replaced by renaming a complete file over it instead of being
truncated and rewritten, so a concurrent hook no longer reads an empty file and skips registration.
An unchanged file is not rewritten, and a symlinked file stays a symlink.
