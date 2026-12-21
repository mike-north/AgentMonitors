## 2026-12-14 — Wait for published pull watcher definitions (Refs #775, 002 §2.2)

A pull watcher that detects an unpublished edit within the same source scope releases its reservation and waits for reconciliation to publish a definition or for the watcher to stop. The wait performs no filesystem rereads or acquisition writes. A zero-interval watcher resumes after reconciliation and places its next observation in the newly configured rollup hold.
