## 2026-12-22 — Schedule examples and scaffold use `cadence` (001 §7, 003 §5, 005 §1–2, Appendix A) — Refs #836

The `schedule` scaffold and examples put `cron` and `timezone` under `watch:` while 001 §3.1 names the
top-level `cadence` block. They now use `cadence`; `watch.cron` and `watch.timezone` stay accepted,
and `cadence` wins when both are present. 005 also now names the per-uid long-socket fallback that
002 §10.3 specifies, and its command inventory lists `watch` as implemented, matching §14.4.
