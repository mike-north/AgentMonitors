## 2026-12-22 — Headless session reads are activity (002 §6.2, §10.2, 005) — Refs #808

`events list --session` and a successful `events ack` now advance the session's last activity and
revive a session that inactivity retired, so a polled headless session no longer goes dormant and
lets the daemon reap itself. Ended and suspended sessions are unaffected. `session open` notes the
30 minute bound on stderr. Updated 002 §6.2/§10.2, 005 and roadmap G23.
