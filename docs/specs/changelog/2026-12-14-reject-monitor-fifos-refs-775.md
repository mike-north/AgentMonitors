## 2026-12-14 — Reject FIFO monitor files (001 monitor input admission) — Refs #775

Monitor-file intake opens without waiting for FIFO writers and rejects opened
descriptors that are not regular files. Stalled filesystems remain unbounded.
