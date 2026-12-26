/**
 * Suites that kill or fault a real daemon at every durable write. They run
 * alone, like the serial suite, through `vitest.kill-fault.config.ts`.
 * @internal
 */
export const killFaultTestFiles = [
  'src/commands/daemon-ingress-kill-fault.integration.test.ts',
  'src/commands/daemon-retry-kill-fault.integration.test.ts',
];

/**
 * Package-relative paths shared by the parallel and serial Vitest configs.
 * @internal
 */
export const serialTestFiles = [
  'src/concurrent-spawn.test.ts',
  'src/input-limits.integration.test.ts',
  'src/detached-spawn.test.ts',
  'src/commands/daemon-detach.integration.test.ts',
  // Detached daemons started by hand, then reached through hook commands.
  'src/commands/manual-host-wiring.integration.test.ts',
  'src/commands/daemon-lifecycle.integration.test.ts',
  'src/commands/daemon-crash-recovery.integration.test.ts',
  'src/commands/daemon-restart-sweep.integration.test.ts',
  'src/commands/verify.integration.test.ts',
  // Waits for a real channel subprocess to exit on its own.
  'src/channel-shutdown.integration.test.ts',
  // Installed hooks and daemon IPC require the serial subprocess budget.
  'src/delivery-parity.integration.test.ts',
  'src/commands/transport-health.integration.test.ts',
  // Real daemons and channel servers write the heartbeats doctor reads.
  'src/commands/channel-workspace.integration.test.ts',
  'src/commands/held-notify.integration.test.ts',
  // Preset subprocess captures share the daemon suites' CPU-isolation need.
  'src/commands/pr-alerting-presets.test.ts',
  // Caller-exit timing is measured in a real subprocess.
  'src/commands/source-command-lifetime.test.ts',
  'src/commands/daemon-reaper-lease.integration.test.ts',
  'src/commands/daemon-filesystem.integration.test.ts',
  // Kills and restarts real daemons through installed hook commands.
  'src/commands/delivery-liveness.integration.test.ts',
  // A real daemon plus many CLI subprocesses need the serial budget.
  'src/commands/events-unknown-ids.integration.test.ts',
  'src/commands/events-workspace.integration.test.ts',
  // A real daemon waits out the high-urgency settle window.
  'src/commands/delivery-state.integration.test.ts',
  // Overlapping real daemons and signal delivery on one socket.
  'src/commands/daemon-socket-ownership.integration.test.ts',
  // A real daemon whose idle reaping is timed against CLI subprocesses.
  'src/commands/headless-liveness.integration.test.ts',
  // Detached daemons driven from several directories.
  'src/commands/workspace-resolution.integration.test.ts',
  // Real command and filesystem children prove one workspace cannot stall another.
  'src/workspace-host.integration.test.ts',
  // A lazy-booted daemon must observe within session start's bounded wait.
  'src/commands/session-start-baseline.integration.test.ts',
];
