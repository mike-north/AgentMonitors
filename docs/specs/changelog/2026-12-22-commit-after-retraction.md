## 2026-12-22 — Commit a delivery after one of its events is retracted (002 §9) — Refs #893

Committing a reserved delivery failed with `Event not found` if one of its events had been retracted
in the meantime, so the other events stayed unclaimed and were delivered again. The commit now claims
the events that remain, except a `net` group whose rendered endpoint was retracted: its older events
were not shown, so they stay pending.
