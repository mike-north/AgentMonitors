## 2026-12-14 — Limit workspace delivery recovery to verified defaults (002 §3.2/§6.1/§10.2, 005 §12.2/§13, 006 §5.2.1, 008 §4.4) — Refs #536

Automatic recovery requires the derived socket and original database, verified by the serving
daemon. An outage on a custom endpoint gives the workspace's diagnostic and manual restart
commands when the original settings are known.

Startup revalidates authorization before publishing the socket and starting watchers. Foreground
reservations respect explicit session closure. Pending launches and startup locks use process
start identity, and a dead claimant cannot suppress an unconfirmed outage notice.
