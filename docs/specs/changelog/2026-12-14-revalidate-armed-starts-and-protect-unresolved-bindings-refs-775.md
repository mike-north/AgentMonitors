## 2026-12-14 — Revalidate armed starts and protect unresolved channel bindings (002 §2.2, 006 §12.8, 008 §3.4) — Refs #775

Source starts reread the definition after arming and restore the cadence clock if dispatch is refused. Pull watchers stay active across a skipped cron minute. Monitor lookup admission uses the requested directory, so a stalled symlink leaves unrelated directories eligible. Fresh heartbeats protect unresolved bindings when an alias check runs out of time or capacity.
