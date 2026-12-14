## 2026-12-14 — Reconcile notify edits before watch pulls (Refs #775, 002 §2.2)

After arming the next pull, compare the authored pacing and urgency to the policy published by reconciliation. Wait for a matching policy before pulling again. An admitted span commits before Interpret, and a failed edit during Interpret pauses the next pull until recovery.
