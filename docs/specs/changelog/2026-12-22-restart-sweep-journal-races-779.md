## 2026-12-22 — The restart sweep tolerates concurrent journal writers (008 §4.2, §5.2) — Refs #779

- Before each signal or signal batch, the sweep locks the command journals and re-reads their lives.
  A daemon owner admitted after the sweep's snapshot is never signalled and never anchors its group.
- A life is retired only if every PID hint it has at that moment was accounted for. Otherwise the
  life and its hints stay for a later sweep.
- PID hints are recorded only together with an existing life row. Retiring a life also removes
  hints that earlier releases left without one.
- The write lock is never held while processes are sampled. A journal that stays locked for 50 ms
  withholds the signal.
- A daemon started in the background no longer inherits the marks of the monitor command that
  started it, so a sweep in that command's workspace leaves it alone.

Validated by `libs/core/src/process/command-journal-concurrency.test.ts` and
`apps/cli/src/detached-spawn.test.ts`.
