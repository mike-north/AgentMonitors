## 2026-11-29 — Codex CLI delivery evidence (006 §11) — Refs #689

The Codex CLI TUI uses workspace hooks and, when connected to the shared daemon, active-turn push.
Desktop hook delivery remains unverified. The live record verifies remote TUI push and explicit
acknowledgement. Its hook-driven run verifies that Codex runs the installed SessionStart,
UserPromptSubmit and SessionEnd hooks in a trusted workspace and that an idle thread receives
normal-urgency work at UserPromptSubmit; the CLI hook probe supplies the remaining hook evidence. Remote TUI setup records the
Daybreak compatibility and hook trust requirements.

