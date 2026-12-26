## 2026-12-23 — User-level monitors run in each enabled project (target) (001 §6.1, 002 §2.9, 003 §3.5, 005 §3, roadmap G24) — Refs #194, #258

Each enabled project loads `~/.claude/monitors/` beside its own monitors and keeps separate state for
them. Ids carry a `user:` prefix, and neither root overrides the other. A broken user-level monitor is
skipped and reported without stopping project monitors. Nothing here is built yet.

This replaces three target rules from the 2026-06-30 entry for #194: events without a workspace that
reach every session, rejecting project-relative globs in user-level monitors, and rejecting monitors
that mix path forms. Databases are now separate per workspace, so events without a workspace could not
reach other projects, and each project has its own baseline.
