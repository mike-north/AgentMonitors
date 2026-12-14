## 2026-12-14 — Preserve session registration and stale socket startup (002 §6.1, §10.2, 005 §10.1)

An explicit `session open` resumes the same record and establishes a new registration after
an earlier close. SessionStart uses the configured socket and database. Under the socket
lock, startup can replace an empty placeholder that still has the same file identity and
meets the replacement conditions.
