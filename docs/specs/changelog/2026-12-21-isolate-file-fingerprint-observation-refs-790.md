## 2026-12-21 — Isolate file-fingerprint observation in the daemon (003 §3.2, 008 §3.4) — Refs #790

The daemon now runs the bundled `file-fingerprint` source's `observe()` in a
killable child. The child reports progress after each glob expansion and file
sample, and an observation fails after 10 seconds without progress. Admission is
keyed by each glob's static base directory, so a stall under an absolute path into
another mount does not hold sibling monitors of the same workspace. A stalled
observation fails as an errored observation that keeps the previous checkpoint
and produces no event. Source errors keep their `code` and stack across IPC. A
filesystem helper, including #795's scan helpers, now SIGKILLs itself when its
IPC channel closes, so it does not outlive a daemon that dies without cleanup. The
008 §5.2 signal inventory lists that self-termination, and its guard accepts only a
`SIGKILL` to the current pid. Other workspaces' ticks keep
running and the daemon exits promptly on SIGTERM. The source contract is unchanged,
and in-process callers still run the source directly. A regression case reads a
writerless FIFO through a real `file-fingerprint` monitor, and another SIGKILLs the
daemon while its helper is blocked in that FIFO open.
