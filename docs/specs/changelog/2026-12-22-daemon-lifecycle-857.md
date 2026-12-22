## 2026-12-22 — Daemon lifecycle is reported, not silent (002 §2.1, §10.3; 005 §2, §9, §15; 008 §4.1.2) — Closes #857

- `init`, `daemon run`, `daemon status` and `daemon stop` report a daemon started before its
  workspace was enabled, still running on the global socket, with the command that stops it.
- `daemon run` refuses to start when that daemon has the same database open.
- A monitor interval the daemon's poll interval cannot meet (shorter, or not a whole number of polls)
  is reported at daemon start and by `doctor`, with the effective cadence, a matching next-due and
  one restart command.
- `daemon stop` with no daemon prints `No daemon running.` and exits 0.
- The README and CLI reference describe the idle reap and `--reap-after-ms 0`.

Validated by `apps/cli/src/commands/daemon-lifecycle.integration.test.ts` and
`libs/core/src/runtime/monitor-cadence.test.ts`.
