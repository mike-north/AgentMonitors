## 2026-12-21 — Isolate file-fingerprint observation in the daemon (003 §3.2, 008 §3.4) — Refs #790

The daemon now runs the bundled `file-fingerprint` source's `observe()` in a
killable child with a 10-second elapsed deadline, grouped by the directory its
globs resolve against. A stalled observation fails as an errored observation that
keeps the previous checkpoint and produces no event. Other workspaces' ticks keep
running and the daemon exits promptly on SIGTERM. The source contract is unchanged,
and in-process callers still run the source directly. A regression case reads a
writerless FIFO through a real `file-fingerprint` monitor.
