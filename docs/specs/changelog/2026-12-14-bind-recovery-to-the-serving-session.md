## 2026-12-14 — Bind delivery recovery to the serving session (002 §6.1/§10.2, 005 §10.1/§12.2/§13, 006 §5.2.1, 008 §4.4) — Refs #536

Recovery evidence requires a reply containing the session row. A channel reattaches to an
existing row, and an explicit close remains in force until a newer SessionStart. An abandoned
launch can retry after backoff. Outage instructions use the recorded endpoint when settings
change and include restart commands for the derived defaults. Advisory delivery is at least
once if the reporter exits between host receipt and local confirmation.
