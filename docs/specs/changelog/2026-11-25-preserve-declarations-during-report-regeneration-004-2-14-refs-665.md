## 2026-11-25 — Preserve declarations during report regeneration (004 §2.14) — Refs #665

Report regeneration now depends on each package's own and upstream builds and invokes only
API Extractor with `--local`. Recompilation inside regeneration could delete rollups before
downstream extraction, changing reports despite unchanged source. Build alone emits declarations;
a workspace regression checks stable reports and retained public declaration entry points.
