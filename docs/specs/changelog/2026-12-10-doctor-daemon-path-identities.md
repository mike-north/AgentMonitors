## 2026-12-10 — Doctor compares captured daemon path identities (005 §15) — Refs #424

Doctor compares the serving binary's startup path directly with the current CLI entry's startup
path. The daemon resolves its data root in its own working directory and reports the real absolute
path captured at startup.
