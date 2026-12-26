## 2026-12-22 — Local state is replaced atomically (002 §10.2) — Refs #874

`.claude/agentmonitors.local.md` is replaced by renaming a complete file over it instead of being
truncated and rewritten, so a concurrent hook no longer reads an empty file and skips registration.
An unchanged file is not rewritten, and a symlinked file stays a symlink.
The replacement keeps the file's owner and group and falls back to writing in place where a rename or
that ownership is not permitted. A state file that cannot be written no longer stops `session start`
from registering the session.
