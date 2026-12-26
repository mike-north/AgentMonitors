## 2026-12-22 — Claude hooks follow the project directory (005 §10.4, §10.5, §12.2; 006 §5.0) — Refs #876

For Claude Code, `session start`, `session end` and `hook deliver` take the workspace from
`CLAUDE_PROJECT_DIR` before the payload's `cwd`, which follows the agent after `cd`. Codex is
unchanged.
