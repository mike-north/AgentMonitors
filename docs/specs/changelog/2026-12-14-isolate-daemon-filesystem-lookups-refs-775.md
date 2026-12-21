## 2026-12-14 — Isolate daemon filesystem lookups (002 §2.2, §4.6, 006 §12.8, 008 §3.4, §5.2) — Refs #775

Monitor discovery, revalidation and channel heartbeat path resolution now run in
bounded child processes. An unresolved heartbeat alias yields no match for that
record. The daemon can continue healthy workspace ticks and shut down while a
lookup is stalled. The regression cases use FIFOs to exercise discovery,
revalidation and heartbeat resolution.
