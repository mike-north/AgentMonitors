# Daemon and processes

`agentmonitors daemon run` is a long-running process that ticks on an interval and serves a
Unix socket. `session`, `events` and `hook` commands round-trip through that socket, but
`daemon once` and a few fallbacks run the same work in-process without one
([002 §10](../../../../docs/specs/002-runtime-delivery.md)). When you change runtime behavior,
check that both paths still agree.

## Process hygiene

Agent Monitors starts processes on users' machines (command-poll sources, jq helpers, isolated
filesystem lookups). The rule in [008](../../../../docs/specs/008-reliability-process-hygiene.md)
is that nothing it starts outlives its purpose, and that it only ever kills what is provably its
own.

- Every spawned process has a time bound and terminates its whole tree (008 §3).
- In-flight work stays bounded if the daemon itself dies, and the restart sweep reconciles what a
  dead daemon left behind (008 §4).
- A signal is sent only after identity verification; never kill by name, port or guess
  (008 §5). Adding a new place that sends a signal means adding it to the inventory in 008 §5.2.
- Daemon filesystem work that can stall (monitor discovery, file reads, the `file-fingerprint`
  source's `observe()`) runs in killable child processes, so one stuck workspace cannot block the
  others (008 §3.4).

Many 008 sections are still marked _target_. Check the marker before relying on a guarantee.

## IPC

Messages crossing the socket or a process boundary are validated with Zod on arrival. The wire
protocol and the command list are in 002 §10.4 and §10.5. A new socket command needs both, plus a
CLI entry in [005](../../../../docs/specs/005-cli-reference.md).

## Testing

- Daemon, process, IPC, preset and command-lifetime tests run in the serial suite
  (`pnpm test:serial`), one file at a time, so child processes are not starved of CPU. A new test
  that spawns a real daemon or measures process timing goes in
  `apps/cli/src/serial-test-files.test-support.ts`. The suites that interrupt every durable write run
  the same way in `pnpm test:kill-fault`.
- Every integration test leaves no daemon or child running after it finishes, including when it
  fails. `apps/cli/src/commands/cli.integration.test.ts` shows the cleanup pattern.
- Use fake timers wherever the boundary allows. A test that must use real processes uses the
  shortest workable intervals and says in a comment why fake timers cannot work.
- Crash and kill scenarios belong in real-process tests (see the `daemon-*-fault` and
  `daemon-crash-recovery` integration tests); asserting on a mocked crash does not prove recovery.
