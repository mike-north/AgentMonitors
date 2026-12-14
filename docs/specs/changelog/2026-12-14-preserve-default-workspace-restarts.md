## 2026-12-14 — Preserve default workspace restarts and retry admission (002 §10.2, 006 §5.2.1) — Refs #536

Default restart commands use the original data root and clear inherited endpoint overrides for
the invocation. An expired launch with a live owner only prevents a retry while the socket
lifetime lock is held. Coverage exercises the restart command in a shell with overrides and
checks expired launches with the lock free and held.
