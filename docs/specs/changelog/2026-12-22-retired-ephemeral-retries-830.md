## 2026-12-22 — Retired ephemeral monitors keep their retries attempted (002 §2.7, 005 §15, 007 §4.4) — Refs #830

A pending materialization retry of a cancelled or reaped ephemeral monitor was never attempted
again, because retries drained only while their monitor was evaluated, and the repair commands
refuse a pending retry. Each tick now drains those outboxes too. A retried event goes to the
declaring session unless that session has ended or expired, in which case it is only recorded. A
terminal row of a retired monitor is reported once rather than on every tick (008 §8), and a retry that exhausts its attempts becomes terminal, where
`monitor retry rearm|skip` and doctor apply. Discarding the work at retirement was the other
option; it was not chosen because the retries hold already accepted observations.
