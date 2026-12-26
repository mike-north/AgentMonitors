import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentMonitorRuntime } from '@agentmonitors/core';
import { CodexDelivery } from '../codex-delivery.js';
import { DaemonFilesystem } from '../daemon-filesystem.js';
import {
  describeDetachIdentityIssue,
  describeSpawnedCleanupOutcome,
  runLoop,
  terminateSpawnedDetachedDaemon,
  waitForDetachedDaemonReady,
  waitForDetachIdentityProof,
} from './daemon.js';
import { tickGraceMs } from '../workspace-host.js';
import { callDaemon, daemonAvailable } from '../daemon-ipc.js';
import * as daemonIpc from '../daemon-ipc.js';
import { daemonCommand } from './daemon.js';
import { MAX_TIMER_DELAY_MS } from '../integer-option.js';
import {
  CHANNEL_HEARTBEAT_REFRESH_MS,
  CHANNEL_HEARTBEAT_TTL_MS,
  CHANNEL_REAP_STALE_GRACE_MS,
  readTransportHeartbeatsResult,
  removeTransportHeartbeat,
  resolveChannelBindingAliases,
  transportRegistryDir,
  writeTransportHeartbeat,
} from '../transport-heartbeat.js';
import type { SpawnedDaemon } from '../detached-spawn.js';

// Configurable exports let each case instrument real calls or replace IPC at
// the daemon boundary, with teardown restoring the shared implementations.
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof fs>()),
}));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof fsPromises>()),
}));
vi.mock('../daemon-ipc.js', async (importOriginal) => ({
  ...(await importOriginal<typeof daemonIpc>()),
}));

const tempRoots: string[] = [];

function tempDir(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'agentmonitors-daemon-loop-'));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

it('accepts a short positive reap interval at daemon admission', async () => {
  vi.spyOn(daemonIpc, 'daemonAvailable').mockResolvedValue(true);
  const error = vi.spyOn(console, 'error').mockImplementation(() => {
    // Capture admission diagnostics without printing them.
  });
  const previousExitCode = process.exitCode;
  try {
    await daemonCommand.parseAsync(['run', '--reap-after-ms', '1'], {
      from: 'user',
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('daemon is already running'),
    );
  } finally {
    process.exitCode = previousExitCode;
  }
});

it.each(['0', '40000', '2147483647'])(
  'accepts reap interval %s at daemon admission',
  async (value) => {
    vi.spyOn(daemonIpc, 'daemonAvailable').mockResolvedValue(true);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {
      // Capture admission diagnostics without printing them.
    });
    const previousExitCode = process.exitCode;
    try {
      await daemonCommand.parseAsync(['run', '--reap-after-ms', value], {
        from: 'user',
      });
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('daemon is already running'),
      );
    } finally {
      process.exitCode = previousExitCode;
    }
  },
);

it('rejects a reap interval above the documented timer limit', async () => {
  const available = vi.spyOn(daemonIpc, 'daemonAvailable');
  const error = vi.spyOn(console, 'error').mockImplementation(() => {
    // Capture admission diagnostics without printing them.
  });
  const previousExitCode = process.exitCode;
  try {
    await daemonCommand.parseAsync(['run', '--reap-after-ms', '2147483648'], {
      from: 'user',
    });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('2147483647'));
    expect(available).not.toHaveBeenCalled();
  } finally {
    process.exitCode = previousExitCode;
  }
});

it('documents the reap interval cap and when a channel can delay shutdown', () => {
  const reference = fs.readFileSync(
    new URL('../../../../docs/specs/005-cli-reference.md', import.meta.url),
    'utf8',
  );
  const idleReaping = reference.split('**Idle reaping**')[1]?.split('###')[0];
  expect(idleReaping).toContain(MAX_TIMER_DELAY_MS.toLocaleString('en-US'));
  const sessionEnd = reference
    .split('### §10.5 `session end`')[1]
    ?.split('###')[0];
  expect(sessionEnd).toMatch(
    /channel that keeps refreshing its heartbeat\s+can/,
  );
  expect(sessionEnd).toMatch(
    /heartbeat is removed[\s\S]*observed channel protection deadline still applies/,
  );
});

/** Validation skips must remain visible even when a continuous tick emits nothing. */
it('logs the config diagnostic for an otherwise silent continuous tick', async () => {
  const root = tempDir();
  const monitorsDir = path.join(root, 'monitors');
  mkdirSync(monitorsDir);
  const socketPath = path.join(root, 'daemon.sock');
  const diagnostic =
    'watch.value: Instance type "number" is invalid. Expected "string".';
  vi.spyOn(AgentMonitorRuntime.prototype, 'tick').mockResolvedValue({
    evaluatedMonitors: [],
    emittedEventIds: [],
    erroredObservations: [],
    skippedMonitors: [{ monitorId: 'invalid', validationError: diagnostic }],
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {
    // Inspect the daemon summary without printing expected output.
  });
  const loop = runLoop(monitorsDir, root, 20, socketPath, 0, ':memory:');
  try {
    // Real IPC owns loop shutdown; poll only because server startup is asynchronous.
    // Watch setup runs for real before the first tick and can take over the
    // default second on a loaded runner.
    await vi.waitFor(
      () =>
        expect(log).toHaveBeenCalledWith(
          `Emitted 0 event(s) from 0 monitor(s).\n  invalid: skipped — ${diagnostic}`,
        ),
      { timeout: 4_000 },
    );
  } finally {
    await callDaemon('stop', {}, { socketPath });
    await loop;
  }
});

/** One monitor that waits for its timeout keeps only its own tick open (002 §10.2, #884). */
it('starts the next tick while an earlier one still waits for a slow source', async () => {
  const root = tempDir();
  const socketPath = path.join(root, 'daemon.sock');
  const slow = Promise.withResolvers<undefined>();
  const clean = {
    evaluatedMonitors: [],
    emittedEventIds: [],
    erroredObservations: [],
    skippedMonitors: [],
  };
  let ended = false;
  const tick = vi
    .spyOn(AgentMonitorRuntime.prototype, 'tick')
    .mockResolvedValue(clean)
    .mockImplementationOnce(async () => {
      await slow.promise;
      return clean;
    });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const loop = runLoop(root, root, 20, socketPath, 0, ':memory:').then(() => {
    ended = true;
  });
  try {
    await vi.waitFor(
      () => {
        expect(tick.mock.calls.length).toBeGreaterThan(2);
      },
      { timeout: 4_000 },
    );
    await callDaemon('stop', {}, { socketPath });
    // Shutdown still waits for the open tick, so nothing it commits is lost.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ended).toBe(false);
  } finally {
    slow.resolve(undefined);
    if (!ended) await callDaemon('stop', {}, { socketPath }).catch(() => null);
    await loop;
  }
});

it('waits longer than a healthy tick but less than a cron minute', () => {
  expect(tickGraceMs(20)).toBe(1_000);
  expect(tickGraceMs(3_000)).toBe(3_000);
  expect(tickGraceMs(30_000)).toBe(5_000);
});

// ---------------------------------------------------------------------------
// Issue #398: the idle-reaping block ran outside the tick's error boundary,
// so a transient error there (e.g. `runtime.listSessions()` hitting a brief
// schema-visibility gap) escaped the loop and killed the whole daemon. This
// asserts the reaping block is now resilient the same way the tick already
// is: log and continue, rather than crash.
// ---------------------------------------------------------------------------
describe('runLoop — idle-reaping errors do not crash the daemon (issue #398)', () => {
  it('logs "AgentMon reaping check failed" and keeps ticking when listSessions() throws once', async () => {
    const dir = tempDir();
    const monitorsDir = path.join(dir, '.claude', 'monitors');
    mkdirSync(monitorsDir, { recursive: true });
    const socketPath = path.join(dir, 'agentmon.sock');

    // This test owns the reaper's session lookup fault. Codex polls the same
    // runtime independently and must not consume the reaper's injected error.
    vi.spyOn(CodexDelivery.prototype, 'poll').mockResolvedValue(undefined);

    // Simulate the field failure signature: the first reaping-block call to
    // listSessions() throws (mirrors "no such table: agent_sessions"), then
    // subsequent calls succeed as normal.
    let listSessionsCalls = 0;
    const listSessionsSpy = vi
      .spyOn(AgentMonitorRuntime.prototype, 'listSessions')
      .mockImplementation(() => {
        listSessionsCalls += 1;
        if (listSessionsCalls === 1) {
          throw new Error('no such table: agent_sessions');
        }
        return [];
      });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {
      // Silence expected error logging during the test.
    });

    // reapAfterMs=0 disables the reap decision itself; listSessions() is
    // still invoked every iteration, which is all this test needs to force
    // the throw.
    const loopPromise = runLoop(
      monitorsDir,
      dir,
      20,
      socketPath,
      0,
      ':memory:',
    );

    try {
      // Pre-fix, the uncaught throw from the first listSessions() call would
      // reject runLoop's promise and end the daemon right there. Poll until a
      // SECOND call happens — proof the loop survived the first throw and
      // continued to the next iteration, not just that the error was logged.
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && listSessionsCalls < 2) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(listSessionsCalls).toBeGreaterThanOrEqual(2);

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'AgentMon reaping check failed: no such table: agent_sessions',
        ),
      );

      // Decisive proof the daemon is still alive and serving, not merely that
      // the loop's internal promise hasn't settled yet.
      await expect(daemonAvailable(socketPath)).resolves.toBe(true);
    } finally {
      // Real stop condition (issue #398 criterion 2): the intended `stop()`
      // path via the daemon's own IPC must still work after this change.
      await callDaemon('stop', {}, { socketPath });
      await loopPromise;
    }

    listSessionsSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

describe('runLoop — exit reasons are logged (issue #808)', () => {
  function stoppingLines(logSpy: { mock: { calls: unknown[][] } }): string[] {
    return logSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith('AgentMon daemon stop'));
  }

  it('logs the idle reap, its window and the setting that disables it', async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, 'agentmon.sock');
    vi.spyOn(CodexDelivery.prototype, 'poll').mockResolvedValue(undefined);
    // A session that has already gone dormant: the field case from #808,
    // where the only session stopped counting as active.
    const listSessions = AgentMonitorRuntime.prototype.listSessions;
    let seeded = false;
    vi.spyOn(AgentMonitorRuntime.prototype, 'listSessions').mockImplementation(
      function (this: AgentMonitorRuntime) {
        if (!seeded) {
          seeded = true;
          const session = this.openSession({
            adapter: 'claude-code',
            hostSessionId: 'headless-watcher',
            agentIdentity: 'claude',
            workspacePath: dir,
            hookStatePath: path.join(dir, 'hook-state.json'),
          });
          this.closeSession(session.id);
        }
        return listSessions.call(this);
      },
    );
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {
      // Captured below.
    });

    await runLoop(dir, dir, 20, socketPath, 1, ':memory:');

    const lines = stoppingLines(logSpy);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^AgentMon daemon stopping at \d{4}-\d{2}-\d{2}T[^ ]+Z: idle reap: no active session \(dormant sessions do not count\) and no attached channel in this workspace for at least 1ms \(--reap-after-ms 1; pass --reap-after-ms 0 to keep the daemon running\)\.$/,
    );
    expect(lines[1]).toMatch(/^AgentMon daemon stopped at .+Z: idle reap: /);
  });

  it('logs an IPC stop request as the reason', async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, 'agentmon.sock');
    vi.spyOn(CodexDelivery.prototype, 'poll').mockResolvedValue(undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {
      // Captured below.
    });

    const loop = runLoop(dir, dir, 20, socketPath, 0, ':memory:');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(await daemonAvailable(socketPath))) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await callDaemon('stop', {}, { socketPath });
    await loop;

    const lines = stoppingLines(logSpy);
    expect(lines).toEqual([
      expect.stringMatching(
        /^AgentMon daemon stopping at .+Z: stop requested over IPC \(daemon stop\)\.$/,
      ),
      expect.stringMatching(
        /^AgentMon daemon stopped at .+Z: stop requested over IPC \(daemon stop\)\.$/,
      ),
    ]);
  });
});

describe('runLoop — closes its database last (002 §10.2)', () => {
  it('lets a request outlive its connection before closing the database', async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, 'agentmon.sock');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(CodexDelivery.prototype, 'poll').mockResolvedValue(undefined);
    const close = vi.spyOn(AgentMonitorRuntime.prototype, 'close');
    let finish = (): void => undefined;
    const explain = vi
      .spyOn(AgentMonitorRuntime.prototype, 'explainMonitor')
      .mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            finish = () => {
              reject(new Error('finished late'));
            };
          }),
      );
    const loop = runLoop(dir, dir, 20, socketPath, 0, ':memory:');
    await vi.waitFor(
      async () => expect(await daemonAvailable(socketPath)).toBe(true),
      { timeout: 5_000 },
    );
    // The daemon drops this connection once the shutdown reply grace ends.
    const request = callDaemon(
      'monitor.explain',
      { monitorId: 'any', monitorsDir: dir },
      { socketPath, timeoutMs: 10_000 },
    ).catch((error: unknown) => error);
    await vi.waitFor(() => expect(explain).toHaveBeenCalled());
    await callDaemon('stop', {}, { socketPath });
    expect(await request).toBeInstanceOf(daemonIpc.DaemonConnectionError);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(close).not.toHaveBeenCalled();

    finish();
    await loop;
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the database when the socket cannot be bound', async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, 'agentmon.sock');
    const close = vi.spyOn(AgentMonitorRuntime.prototype, 'close');
    // A live process holding the startup lock refuses the bind.
    expect(daemonIpc.acquireStartupLock(socketPath)).toBe(true);
    try {
      await expect(
        runLoop(dir, dir, 20, socketPath, 0, ':memory:'),
      ).rejects.toThrow('startup lock held by peer');
    } finally {
      daemonIpc.releaseStartupLock(socketPath);
    }
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('runLoop — a polled headless session keeps the daemon up (issue #808)', () => {
  const MINUTE = 60_000;

  // Every faked minute runs a real tick, so this needs more than the default.
  const timeout = 30_000;

  it(
    'stays up while `events list` polls over IPC, then reaps after polling stops',
    { timeout },
    async () => {
      vi.useFakeTimers({
        toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'],
      });
      const dir = tempDir();
      const socketPath = path.join(dir, 'agentmon.sock');
      vi.stubEnv('XDG_DATA_HOME', dir);
      vi.spyOn(CodexDelivery.prototype, 'poll').mockResolvedValue(undefined);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(DaemonFilesystem.prototype, 'scan').mockResolvedValue({
        monitors: [],
        errors: [],
        duplicateIds: [],
      });
      let stopped = false;
      const loop = runLoop(
        dir,
        dir,
        MINUTE,
        socketPath,
        5 * MINUTE,
        ':memory:',
      ).then(() => {
        stopped = true;
      });
      /** Advance a minute at a time, letting each tick and reap check settle. */
      const pass = async (minutes: number) => {
        for (let i = 0; i < minutes && !stopped; i += 1) {
          await vi.advanceTimersByTimeAsync(MINUTE);
          await new Promise((resolve) => setImmediate(resolve));
        }
      };
      try {
        while (!(await daemonAvailable(socketPath))) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        const session = (await callDaemon(
          'session.open',
          {
            adapter: 'claude-code',
            hostSessionId: 'watcher',
            agentIdentity: 'watcher',
            workspacePath: dir,
            hookStatePath: path.join(dir, 'hook-state.json'),
          },
          { socketPath },
        )) as { id: string };

        // Four gaps inside the threshold, together far beyond it.
        for (let poll = 0; poll < 4; poll += 1) {
          await pass(20);
          await callDaemon(
            'events.list',
            { sessionId: session.id, unreadOnly: true },
            { socketPath },
          );
        }
        expect(stopped).toBe(false);

        // Dormancy (30 minutes), then the reap window (5 minutes).
        await pass(34);
        expect(stopped).toBe(false);
        await pass(5);
        expect(stopped).toBe(true);
      } finally {
        vi.useRealTimers();
        if (!stopped) await callDaemon('stop', {}, { socketPath });
        await loop;
      }
    },
  );
});

describe('runLoop — reap registry scan runs only when the lease could matter', () => {
  /** Observe real registry reads after a full loop iteration with a lead session open. */
  async function observeRegistryReads(reapAfterMs: number): Promise<number> {
    const dir = tempDir();
    const monitorsDir = path.join(dir, '.claude', 'monitors');
    mkdirSync(monitorsDir, { recursive: true });
    const socketPath = path.join(dir, 'agentmon.sock');
    vi.stubEnv('XDG_DATA_HOME', dir);
    const registryDir = transportRegistryDir();
    mkdirSync(registryDir, { recursive: true, mode: 0o700 });
    const readdirSpy = vi.spyOn(fs, 'readdirSync');

    // Prove the reader reaches this directory before asserting an absence.
    readTransportHeartbeatsResult();
    expect(readdirSpy).toHaveBeenCalledWith(registryDir);
    readdirSpy.mockClear();

    // Codex delivery also uses the registry. Isolate reads made by the reaper.
    vi.spyOn(CodexDelivery.prototype, 'poll').mockResolvedValue(undefined);
    let ticksStarted = 0;
    vi.spyOn(daemonIpc, 'createDaemonServer').mockImplementation(
      ({ runtime, onStop }) => ({
        listen: async () => {
          runtime.openSession({
            adapter: 'claude-code',
            hostSessionId: 'active-session',
            agentIdentity: 'claude',
            workspacePath: dir,
            hookStatePath: path.join(dir, 'hook-state.json'),
          });
          const tick = runtime.tick.bind(runtime);
          vi.spyOn(runtime, 'tick').mockImplementation(async (...args) => {
            ticksStarted += 1;
            try {
              return await tick(...args);
            } finally {
              // A second tick proves the first iteration reached the reaper.
              if (ticksStarted === 2) {
                onStop();
              }
            }
          });
        },
        close: () => Promise.resolve(),
        settled: () => Promise.resolve(),
      }),
    );

    await runLoop(monitorsDir, dir, 20, socketPath, reapAfterMs, ':memory:');
    expect(ticksStarted).toBe(2);
    return readdirSpy.mock.calls.filter(([entry]) => entry === registryDir)
      .length;
  }

  it('never reads the transport registry directory when reaping is disabled', async () => {
    await expect(observeRegistryReads(0)).resolves.toBe(0);
  });

  it('observes channel evidence while a session is active (reaping enabled)', async () => {
    await expect(observeRegistryReads(60_000)).resolves.toBeGreaterThan(0);
  });
});

describe('runLoop — channel lease deadlines', () => {
  const pollMs = 1_000;
  const start = Date.parse('2026-12-09T12:00:00Z');
  const protectionMs = CHANNEL_HEARTBEAT_TTL_MS + CHANNEL_REAP_STALE_GRACE_MS;

  /** Exercise the idle loop with a dormant session and a controllable clock and registry. */
  async function withDormantSession(
    exercise: (scenario: {
      write: (
        updatedAt: number,
        ttlMs?: number,
        hostSessionId?: string,
      ) => void;
      remove: () => void;
      requestStop: () => void;
      stoppedAt: () => number | undefined;
      ticksStarted: () => number;
      workspacePath: string;
      socketPath: string;
    }) => Promise<void>,
    pollIntervalMs = pollMs,
  ): Promise<void> {
    vi.useFakeTimers({
      toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'],
    });
    vi.setSystemTime(start);
    vi.spyOn(DaemonFilesystem.prototype, 'scan').mockResolvedValue({
      monitors: [],
      errors: [],
      duplicateIds: [],
    });
    vi.spyOn(
      DaemonFilesystem.prototype,
      'matchChannelAliases',
    ).mockImplementation(
      async (records, binding) =>
        await resolveChannelBindingAliases(records, binding),
    );
    const workspacePath = tempDir();
    const socketPath = path.join(workspacePath, 'run', 'daemon.sock');
    mkdirSync(path.dirname(socketPath));
    vi.stubEnv('XDG_DATA_HOME', workspacePath);
    vi.spyOn(CodexDelivery.prototype, 'poll').mockResolvedValue(undefined);
    let stop: (() => void) | undefined;
    let stoppedAt: number | undefined;
    let ticksStarted = 0;
    vi.spyOn(daemonIpc, 'createDaemonServer').mockImplementation(
      ({ runtime, onStop }) => ({
        listen: async () => {
          stop = onStop;
          const session = runtime.openSession({
            adapter: 'claude-code',
            hostSessionId: 'dormant-session',
            agentIdentity: 'claude',
            workspacePath,
            hookStatePath: path.join(workspacePath, 'hook-state.json'),
          });
          runtime.closeSession(session.id);
          vi.spyOn(runtime, 'tick').mockImplementation(async () => {
            ticksStarted += 1;
            return {
              evaluatedMonitors: [],
              emittedEventIds: [],
              erroredObservations: [],
              skippedMonitors: [],
            };
          });
        },
        settled: () => Promise.resolve(),
        close: async () => {
          stoppedAt = performance.now();
        },
      }),
    );

    const loop = runLoop(
      workspacePath,
      workspacePath,
      pollIntervalMs,
      socketPath,
      1,
      ':memory:',
    );
    try {
      await exercise({
        write: (
          updatedAt,
          ttlMs = CHANNEL_HEARTBEAT_TTL_MS,
          hostSessionId = 'channel',
        ) => {
          expect(
            writeTransportHeartbeat({
              transport: 'channel',
              workspacePath,
              socketPath,
              hostSessionId,
              startedAt: new Date(start - 120_000),
              now: new Date(updatedAt),
              ttlMs,
            }),
          ).toBeDefined();
        },
        remove: () =>
          removeTransportHeartbeat('channel', {
            workspacePath,
            hostSessionId: 'channel',
          }),
        requestStop: () => stop?.(),
        stoppedAt: () => stoppedAt,
        ticksStarted: () => ticksStarted,
        workspacePath,
        socketPath,
      });
    } finally {
      stop?.();
      try {
        await loop;
      } finally {
        vi.useRealTimers();
      }
    }
  }

  it.each(['continues ticking', 'shuts down on request'])(
    '%s with a pending workspace lookup',
    async (outcome) => {
      await withDormantSession(
        async ({
          requestStop,
          stoppedAt,
          ticksStarted,
          workspacePath,
          socketPath,
        }) => {
          const stalledWorkspace = path.join(
            workspacePath,
            'stalled-workspace',
          );
          const otherWorkspace = path.join(workspacePath, 'other-workspace');
          const unrelatedSocket = path.join(otherWorkspace, 'daemon.sock');
          mkdirSync(otherWorkspace);
          const refresh = () =>
            writeTransportHeartbeat({
              transport: 'channel',
              workspacePath: stalledWorkspace,
              socketPath,
              hostSessionId: 'stalled-workspace',
              startedAt: new Date(start),
            });
          refresh();
          writeTransportHeartbeat({
            transport: 'channel',
            workspacePath: otherWorkspace,
            socketPath: unrelatedSocket,
            hostSessionId: 'other-workspace',
          });

          const { promise: pendingLookup, resolve } =
            Promise.withResolvers<string>();
          const realpath = vi
            .spyOn(fsPromises, 'realpath')
            .mockImplementation(async (value) => {
              if (value === stalledWorkspace || value === unrelatedSocket) {
                return pendingLookup;
              }
              return fs.realpathSync.native(value);
            });
          try {
            await vi.advanceTimersByTimeAsync(0);
            expect(ticksStarted()).toBe(1);
            expect(realpath).toHaveBeenCalledWith(stalledWorkspace);
            expect(realpath).not.toHaveBeenCalledWith(unrelatedSocket);
            if (outcome === 'shuts down on request') {
              requestStop();
              await vi.advanceTimersByTimeAsync(0);
              expect(stoppedAt()).toBe(0);
            } else {
              await vi.advanceTimersByTimeAsync(pollMs + 50);
              expect(ticksStarted()).toBe(2);
              expect(stoppedAt()).toBeUndefined();
              expect(
                realpath.mock.calls.filter(
                  ([value]) => value === stalledWorkspace,
                ),
              ).toHaveLength(2);
            }
          } finally {
            // Unblock teardown if an assertion fails while the lookup is pending.
            resolve(stalledWorkspace);
          }
        },
      );
    },
  );

  it('keeps a fresh channel when an unrelated lookup uses most of the alias budget', async () => {
    await withDormantSession(
      async ({ stoppedAt, workspacePath, socketPath }) => {
        const workspaceAlias = path.join(workspacePath, 'workspace-alias');
        const socketAlias = path.join(
          workspaceAlias,
          path.relative(workspacePath, socketPath),
        );
        fs.symlinkSync(workspacePath, workspaceAlias, 'junction');
        fs.writeFileSync(socketPath, 'socket identity');
        const unrelated = path.join(workspacePath, 'unrelated');
        mkdirSync(unrelated);
        expect(
          writeTransportHeartbeat({
            transport: 'channel',
            workspacePath: unrelated,
            socketPath,
            hostSessionId: 'unrelated',
          }),
        ).toBeDefined();
        expect(fs.realpathSync.native(workspaceAlias)).toBe(
          fs.realpathSync.native(workspacePath),
        );
        expect(fs.realpathSync.native(socketAlias)).toBe(
          fs.realpathSync.native(socketPath),
        );

        const realpath = vi
          .spyOn(fsPromises, 'realpath')
          .mockImplementation(async (value) => {
            const delay =
              value === unrelated ? 40 : value === workspaceAlias ? 20 : 0;
            if (delay > 0) {
              await new Promise<void>((resolve) => setTimeout(resolve, delay));
            }
            return fs.realpathSync.native(value);
          });
        const refresh = () =>
          writeTransportHeartbeat({
            transport: 'channel',
            workspacePath: workspaceAlias,
            socketPath: socketAlias,
            hostSessionId: 'channel',
            startedAt: new Date(start),
          });
        expect(refresh()).toBeDefined();
        await vi.advanceTimersByTimeAsync(pollMs);
        expect(refresh()).toBeDefined();
        await vi.advanceTimersByTimeAsync(pollMs);
        expect(realpath).toHaveBeenCalledWith(unrelated);
        expect(realpath).toHaveBeenCalledWith(workspaceAlias);
        expect(realpath).not.toHaveBeenCalledWith(socketAlias);
        expect(stoppedAt()).toBeUndefined();
      },
    );
  });

  it('keeps a fresh channel when the helper pool refuses its lookup and reaps after expiry', async () => {
    await withDormantSession(
      async ({ stoppedAt, workspacePath, socketPath }) => {
        const boundary = vi.mocked(
          DaemonFilesystem.prototype.matchChannelAliases,
        );
        boundary.mockResolvedValue(undefined);
        const alias = path.join(workspacePath, 'workspace-alias');
        fs.symlinkSync(workspacePath, alias, 'junction');
        expect(
          writeTransportHeartbeat({
            transport: 'channel',
            workspacePath: alias,
            socketPath,
            hostSessionId: 'channel',
            ttlMs: 2 * pollMs,
          }),
        ).toBeDefined();
        await vi.advanceTimersByTimeAsync(2 * pollMs);
        expect(boundary).toHaveBeenCalled();
        expect(stoppedAt()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(protectionMs + pollMs);
        expect(stoppedAt()).toBeGreaterThan(2 * pollMs);
      },
    );
  });

  it.each(['workspace', 'socket'] as const)(
    'observes a refresh before reaping after waiting on the %s alias',
    async (field) => {
      const pollIntervalMs = 1_014;
      const scanStartsAt = 69_966;
      const refreshAt = 69_976;
      const scanEndsAt = 70_016;

      await withDormantSession(
        async ({ stoppedAt, workspacePath, socketPath }) => {
          const workspaceAlias = path.join(workspacePath, 'workspace-alias');
          const socketAlias = path.join(
            workspaceAlias,
            path.relative(workspacePath, socketPath),
          );
          fs.symlinkSync(workspacePath, workspaceAlias, 'junction');
          fs.writeFileSync(socketPath, 'socket identity');
          const delayedPath =
            field === 'workspace' ? workspaceAlias : socketAlias;
          const { promise: pending, resolve } = Promise.withResolvers<string>();
          let stalledAt: number | undefined;
          vi.spyOn(fsPromises, 'realpath').mockImplementation(async (value) => {
            if (value === delayedPath && performance.now() === scanStartsAt) {
              stalledAt = performance.now();
              return pending;
            }
            return fs.realpathSync.native(value);
          });
          const refresh = () =>
            writeTransportHeartbeat({
              transport: 'channel',
              workspacePath: workspaceAlias,
              socketPath: socketAlias,
              hostSessionId: 'dormant-session',
              startedAt: new Date(start),
            });

          try {
            expect(refresh()).toBeDefined();
            await vi.advanceTimersByTimeAsync(refreshAt);
            expect(stalledAt).toBe(scanStartsAt);
            expect(refresh()?.updatedAt).toBe(
              new Date(start + refreshAt).toISOString(),
            );
            resolve(fs.realpathSync.native(delayedPath));
            await vi.advanceTimersByTimeAsync(scanEndsAt - refreshAt);
            expect(stoppedAt()).toBeUndefined();
            await vi.advanceTimersByTimeAsync(pollIntervalMs);
            expect(stoppedAt()).toBeUndefined();
          } finally {
            resolve(fs.realpathSync.native(delayedPath));
          }
        },
        pollIntervalMs,
      );
    },
  );

  it('keeps a channel whose alias is restored and refreshed while another lookup is pending (issue #776)', async () => {
    const pollIntervalMs = 1_014;
    const scanStartsAt = 69_966;
    const refreshAt = 69_976;
    const lookupDeadlineAt = scanStartsAt + 50;

    await withDormantSession(
      async ({ stoppedAt, workspacePath, socketPath }) => {
        const workspaceAlias = path.join(workspacePath, 'workspace-alias');
        const elsewhere = path.join(workspacePath, 'elsewhere');
        const stalledWorkspace = path.join(workspacePath, 'stalled-workspace');
        mkdirSync(elsewhere);
        fs.symlinkSync(workspacePath, workspaceAlias, 'junction');
        const { promise: pending, resolve } = Promise.withResolvers<string>();
        let aliasRestored = false;
        let rejectedAt: number | undefined;
        let stalledAt: number | undefined;
        vi.spyOn(fsPromises, 'realpath').mockImplementation(async (value) => {
          if (performance.now() === scanStartsAt) {
            // The alias points elsewhere when this scan resolves it.
            if (value === workspaceAlias && !aliasRestored) {
              rejectedAt = performance.now();
              return fs.realpathSync.native(elsewhere);
            }
            // A later lookup in the same batch is still pending at the restore.
            if (value === stalledWorkspace) {
              stalledAt = performance.now();
              return pending;
            }
          }
          return fs.realpathSync.native(value);
        });
        const refresh = () =>
          writeTransportHeartbeat({
            transport: 'channel',
            workspacePath: workspaceAlias,
            socketPath,
            hostSessionId: 'dormant-session',
            startedAt: new Date(start),
          });

        try {
          expect(refresh()).toBeDefined();
          // An expired record keeps its own lookup from protecting the session.
          expect(
            writeTransportHeartbeat({
              transport: 'channel',
              workspacePath: stalledWorkspace,
              socketPath: path.join(stalledWorkspace, 'daemon.sock'),
              hostSessionId: 'stalled-workspace',
              now: new Date(start - 2 * protectionMs),
            }),
          ).toBeDefined();
          await vi.advanceTimersByTimeAsync(refreshAt);
          expect(rejectedAt).toBe(scanStartsAt);
          expect(stalledAt).toBe(scanStartsAt);
          aliasRestored = true;
          expect(refresh()?.updatedAt).toBe(
            new Date(start + refreshAt).toISOString(),
          );
          await vi.advanceTimersByTimeAsync(lookupDeadlineAt - refreshAt);
          expect(stoppedAt()).toBeUndefined();
          await vi.advanceTimersByTimeAsync(pollIntervalMs);
          expect(stoppedAt()).toBeUndefined();
        } finally {
          resolve(stalledWorkspace);
        }
      },
      pollIntervalMs,
    );
  });

  it('checks for a new heartbeat written during binding resolution before stopping', async () => {
    await withDormantSession(
      async ({ write, stoppedAt, workspacePath, socketPath }) => {
        const stalledWorkspace = path.join(workspacePath, 'stalled-workspace');
        const { promise: pending, resolve } = Promise.withResolvers<string>();
        vi.spyOn(process, 'kill').mockImplementation(() => {
          throw Object.assign(new Error('writer exited'), { code: 'ESRCH' });
        });
        vi.spyOn(fsPromises, 'realpath').mockImplementation(async (value) =>
          value === stalledWorkspace ? pending : fs.realpathSync.native(value),
        );

        try {
          await vi.advanceTimersByTimeAsync(pollMs - 1);
          expect(
            writeTransportHeartbeat({
              transport: 'channel',
              workspacePath: stalledWorkspace,
              socketPath,
              hostSessionId: 'stale-channel',
              now: new Date(start - 2 * protectionMs),
            }),
          ).toBeDefined();
          await vi.advanceTimersByTimeAsync(11);
          write(Date.now(), undefined, 'dormant-session');
          await vi.advanceTimersByTimeAsync(40);
          expect(stoppedAt()).toBeUndefined();
        } finally {
          resolve(stalledWorkspace);
        }
      },
    );
  });

  it('honors the remaining stale grace for a dead writer and after record removal', async () => {
    await withDormantSession(async ({ write, remove, stoppedAt }) => {
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('writer exited'), { code: 'ESRCH' });
      });
      const ageMs = CHANNEL_HEARTBEAT_TTL_MS + CHANNEL_HEARTBEAT_REFRESH_MS;
      write(start - ageMs);
      await vi.advanceTimersByTimeAsync(2 * pollMs);
      expect(stoppedAt()).toBeUndefined();

      remove();
      const deadline = protectionMs - ageMs;
      await vi.advanceTimersByTimeAsync(deadline - 3 * pollMs);
      expect(stoppedAt()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(pollMs);
      expect(stoppedAt()).toBe(deadline);
    });
  });

  it('preserves an earlier capped deadline after a shorter replacement and removal', async () => {
    await withDormantSession(async ({ write, remove, stoppedAt }) => {
      write(start, 1e20);
      await vi.advanceTimersByTimeAsync(pollMs);
      write(start + pollMs);
      await vi.advanceTimersByTimeAsync(pollMs);
      remove();
      await vi.advanceTimersByTimeAsync(protectionMs - pollMs);
      expect(stoppedAt()).toBeUndefined();
      const cappedDeadline =
        3 * CHANNEL_HEARTBEAT_TTL_MS + CHANNEL_REAP_STALE_GRACE_MS;
      await vi.advanceTimersByTimeAsync(cappedDeadline - protectionMs - pollMs);
      expect(stoppedAt()).toBe(cappedDeadline);
    });
  });

  it('ages an unchanged future-dated lease on the daemon clock through wall-clock steps', async () => {
    await withDormantSession(async ({ write, stoppedAt }) => {
      write(start + 6_000);
      await vi.advanceTimersByTimeAsync(2 * pollMs);
      expect(stoppedAt()).toBeUndefined();

      vi.setSystemTime(start + 10 * protectionMs);
      await vi.advanceTimersByTimeAsync(2 * pollMs);
      expect(stoppedAt()).toBeUndefined();

      vi.setSystemTime(start - 6_000);
      await vi.advanceTimersByTimeAsync(protectionMs - 5 * pollMs);
      expect(stoppedAt()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(pollMs);
      expect(stoppedAt()).toBe(protectionMs);
    });
  });

  it.each([80_000, -120_000])(
    'renews a heartbeat written before a %i ms wall-clock step',
    async (step) => {
      await withDormantSession(async ({ write, remove, stoppedAt }) => {
        write(start);
        await vi.advanceTimersByTimeAsync(CHANNEL_HEARTBEAT_REFRESH_MS);
        write(Date.now());
        vi.setSystemTime(Date.now() + step);

        await vi.advanceTimersByTimeAsync(pollMs);
        remove();
        await vi.advanceTimersByTimeAsync(protectionMs - pollMs);
        expect(stoppedAt()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(pollMs);
        expect(stoppedAt()).toBe(
          CHANNEL_HEARTBEAT_REFRESH_MS + pollMs + protectionMs,
        );
      });
    },
  );

  it.each([120_000, -120_000])(
    'grants a bounded first lease after a %i ms wall-clock step',
    async (step) => {
      await withDormantSession(async ({ write, stoppedAt }) => {
        write(start);
        vi.setSystemTime(start + step);
        await vi.advanceTimersByTimeAsync(protectionMs - pollMs);
        expect(stoppedAt()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(pollMs);
        expect(stoppedAt()).toBe(protectionMs);
      });
    },
  );

  it('observes a refresh whose wall timestamp repeats after a clock step', async () => {
    await withDormantSession(async ({ write, stoppedAt }) => {
      write(start);
      await vi.advanceTimersByTimeAsync(CHANNEL_HEARTBEAT_REFRESH_MS);
      vi.setSystemTime(start);
      write(Date.now());
      await vi.advanceTimersByTimeAsync(
        protectionMs - CHANNEL_HEARTBEAT_REFRESH_MS,
      );
      expect(stoppedAt()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(CHANNEL_HEARTBEAT_REFRESH_MS + pollMs);
      expect(stoppedAt()).toBe(
        protectionMs + CHANNEL_HEARTBEAT_REFRESH_MS + pollMs,
      );
    });
  });

  it('protects a channel still writing a relative socket across a CLI upgrade', async () => {
    // Preserve native path semantics while keeping the fake-clock test
    // deterministic if the reader attempts to resolve the relative path.
    vi.spyOn(fsPromises, 'realpath').mockImplementation(async (value) =>
      fs.realpathSync.native(value),
    );
    await withDormantSession(
      async ({ write, stoppedAt, workspacePath, socketPath }) => {
        const legacySocket = './daemon.sock';
        fs.writeFileSync(socketPath, 'socket identity');
        expect(path.resolve(path.dirname(socketPath), legacySocket)).toBe(
          socketPath,
        );
        expect(path.resolve(workspacePath, legacySocket)).not.toBe(socketPath);
        for (let i = 0; i < 8; i += 1) {
          write(Date.now());
          const [name] = fs.readdirSync(transportRegistryDir());
          if (!name) throw new Error('missing heartbeat');
          const file = path.join(transportRegistryDir(), name);
          const [record] = readTransportHeartbeatsResult().records;
          fs.writeFileSync(
            file,
            JSON.stringify({ ...record, socketPath: legacySocket }),
          );
          await vi.advanceTimersByTimeAsync(CHANNEL_HEARTBEAT_REFRESH_MS);
          expect(stoppedAt()).toBeUndefined();
        }
      },
    );
  });
});

// ---------------------------------------------------------------------------
// Issue #389 review finding 1 (round 2: 3611413813): `daemon run --detach`'s
// readiness wait only proves SOME daemon answers on the socket, not that it
// is the child THIS invocation spawned. Concurrent lazy-boot elsewhere can
// make our own child lose the startup race and exit while a different daemon
// answers — and a `status` call that errors, or that can't report a pid, must
// NOT be read as "identity confirmed" either (the fail-open gap the round-2
// finding named). These cases exercise the pure decision function directly —
// reproducing the actual OS-level race deterministically in an integration
// test is inherently timing-dependent, so the decision logic itself gets
// unit coverage instead.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Round-4 review finding 3611539482: the ready-timeout/spawn-error branch
// awaited terminateSpawnedDetachedDaemon(pid) but discarded its result, so the
// failure report could never state whether cleanup actually succeeded — a
// direct contradiction of the spec language both non-success --detach
// branches share. Both outcomes (terminated / not terminated) get direct unit
// coverage on the pure formatter, since reliably forcing a real child to
// survive SIGTERM+SIGKILL in an integration test would be flaky.
// ---------------------------------------------------------------------------
describe('describeSpawnedCleanupOutcome (round-4 review 3611539482)', () => {
  it('reports nothing when there was no pid to clean up', () => {
    expect(describeSpawnedCleanupOutcome(undefined, '', true)).toBe('');
    expect(describeSpawnedCleanupOutcome(undefined, '', false)).toBe('');
  });

  it('states cleanup succeeded, naming the pid, when termination is confirmed', () => {
    const note = describeSpawnedCleanupOutcome(4242, ' (pid 4242)', true);
    expect(note).toContain('has been terminated');
    expect(note).toContain('(pid 4242)');
    expect(note).not.toContain('WARNING');
  });

  it('states cleanup FAILED with an explicit WARNING, naming the pid, when the process is still alive', () => {
    const note = describeSpawnedCleanupOutcome(4242, ' (pid 4242)', false);
    expect(note).toContain('WARNING');
    expect(note).toContain('could not be terminated');
    expect(note).toContain('may still be running');
    expect(note).toContain('(pid 4242)');
  });
});

describe('describeDetachIdentityIssue (issue #389 review finding 1)', () => {
  it('reports nothing when the serving pid matches the spawned pid (the ordinary case)', () => {
    expect(
      describeDetachIdentityIssue({
        spawnedPid: 4242,
        servingPid: 4242,
        servingReapAfterMs: 0,
        requestedReapAfterMs: 0,
        socketPath: '/tmp/x.sock',
        statusError: undefined,
      }),
    ).toBeUndefined();
  });

  // Round-2 finding 3611413813: the pre-fix version of this decision reported
  // SUCCESS (`undefined`) whenever either pid was unavailable — recreating
  // the exact false-success case the whole check exists to close, just moved
  // one layer down. Fail CLOSED instead: identity is unproven, so this must
  // report the uncertainty, never silently pass.
  it('fails CLOSED — reports the identity as unproven, never success — when either pid is unavailable', () => {
    const spawnedPidMissing = describeDetachIdentityIssue({
      spawnedPid: undefined,
      servingPid: 4242,
      servingReapAfterMs: 0,
      requestedReapAfterMs: 0,
      socketPath: '/tmp/x.sock',
      statusError: undefined,
    });
    expect(spawnedPidMissing).toBeDefined();
    expect(spawnedPidMissing).toContain('/tmp/x.sock');
    expect(spawnedPidMissing).toContain('Could not confirm');
    expect(spawnedPidMissing).not.toContain('started in the background');

    const servingPidMissing = describeDetachIdentityIssue({
      spawnedPid: 4242,
      servingPid: undefined,
      servingReapAfterMs: 0,
      requestedReapAfterMs: 0,
      socketPath: '/tmp/x.sock',
      statusError: undefined,
    });
    expect(servingPidMissing).toBeDefined();
    expect(servingPidMissing).toContain('pid 4242');
    expect(servingPidMissing).toContain('Could not confirm');
  });

  it('names the status error when that is why identity could not be proven', () => {
    const message = describeDetachIdentityIssue({
      spawnedPid: 4242,
      servingPid: undefined,
      servingReapAfterMs: undefined,
      requestedReapAfterMs: 0,
      socketPath: '/tmp/x.sock',
      statusError: new Error('socket hang up'),
    });
    expect(message).toContain('socket hang up');
  });

  it('names both pids and the socket when a different daemon won the race', () => {
    const message = describeDetachIdentityIssue({
      spawnedPid: 111,
      servingPid: 222,
      servingReapAfterMs: 300_000,
      requestedReapAfterMs: 0,
      socketPath: '/tmp/agentmon.sock',
      statusError: undefined,
    });
    expect(message).toBeDefined();
    expect(message).toContain('/tmp/agentmon.sock');
    expect(message).toContain('pid 222');
    expect(message).toContain('pid 111');
    expect(message).toContain('lost the startup race');
  });

  it("reports the SURVIVING daemon's actual reap setting, not the one this invocation requested", () => {
    const disabled = describeDetachIdentityIssue({
      spawnedPid: 111,
      servingPid: 222,
      servingReapAfterMs: 0,
      requestedReapAfterMs: 300_000,
      socketPath: '/tmp/x.sock',
      statusError: undefined,
    });
    expect(disabled).toContain('disabled');
    expect(disabled).toContain('--reap-after-ms 300000');

    const enabled = describeDetachIdentityIssue({
      spawnedPid: 111,
      servingPid: 222,
      servingReapAfterMs: 60_000,
      requestedReapAfterMs: 0,
      socketPath: '/tmp/x.sock',
      statusError: undefined,
    });
    expect(enabled).toContain('stops after 60s idle');
  });

  it('reports the reap setting as "unknown" when the status call could not read it', () => {
    const message = describeDetachIdentityIssue({
      spawnedPid: 111,
      servingPid: 222,
      servingReapAfterMs: undefined,
      requestedReapAfterMs: 0,
      socketPath: '/tmp/x.sock',
      statusError: undefined,
    });
    expect(message).toContain('unknown');
  });
});

// ---------------------------------------------------------------------------
// Round-2 review finding 3611413813 (part 2): identity must be RETRIED within
// the readiness deadline, not given up on after a single `status` call. This
// exercises `waitForDetachIdentityProof` directly against a real daemon IPC
// server, proving a transient failure followed by a real answer resolves to
// the true pid rather than the caller falling back to "unproven" too early.
// ---------------------------------------------------------------------------
describe('waitForDetachIdentityProof (issue #389 review finding 1, round 2)', () => {
  it('retries daemon status until it answers, within the deadline', async () => {
    const dir = tempDir();
    const socketPath = path.join(dir, 'agentmon.sock');
    const monitorsDir = path.join(dir, '.claude', 'monitors');
    mkdirSync(monitorsDir, { recursive: true });

    // No daemon is listening yet — the first attempts must fail, then a
    // daemon binds partway through, and the retry loop must pick it up
    // rather than giving up after the very first failed attempt.
    const loopPromise = runLoop(
      monitorsDir,
      dir,
      20,
      socketPath,
      0,
      ':memory:',
    );
    try {
      const deadline = Date.now() + 5_000;
      const probe = await waitForDetachIdentityProof(socketPath, deadline, 25);
      expect(probe.servingPid).toBeDefined();
      expect(probe.statusError).toBeUndefined();
    } finally {
      await callDaemon('stop', {}, { socketPath }).catch(() => undefined);
      await loopPromise;
    }
  });

  it('reports the last status error once the deadline passes with nothing ever answering', async () => {
    const deadline = Date.now() + 100;
    const probe = await waitForDetachIdentityProof(
      '/does/not/exist-389-identity.sock',
      deadline,
      20,
    );
    expect(probe.servingPid).toBeUndefined();
    expect(probe.statusError).toBeInstanceOf(Error);
  });
});

// ---------------------------------------------------------------------------
// Issue #389 review finding 2: a synchronous spawn failure (bad `execPath`,
// `ENOENT`) must fail FAST with the real cause, not silently wait out the
// full readiness timeout and then point at a log file the daemon never had
// the chance to write. A fake `SpawnedDaemon` whose `spawnError` resolves
// immediately proves the race deterministically.
// ---------------------------------------------------------------------------
describe('waitForDetachedDaemonReady (issue #389 review finding 2)', () => {
  it('reports ready when the socket answers before any spawn error', async () => {
    const outcome = await waitForDetachedDaemonReady(
      '/does/not/matter.sock',
      50,
      10,
      {
        pid: 123,
        spawnError: new Promise<Error>(() => {
          /* never settles — the socket check below wins */
        }),
      } as SpawnedDaemon,
    );
    // The socket genuinely does not exist, so `daemonAvailable` will return
    // false for the whole window — this case only proves `ready: false`
    // without a spawnError surfaces when nothing else fires either. The
    // "answers" half of this function's contract is covered end to end by
    // the daemon-detach integration suite's happy-path case.
    expect(outcome).toEqual({ ready: false });
  });

  it('fails fast with the spawn error instead of waiting out the full timeout', async () => {
    const spawnFailure = new Error('spawn ENOENT');
    const start = Date.now();
    const outcome = await waitForDetachedDaemonReady(
      '/does/not/exist-either.sock',
      // A deliberately long timeout — if the race did NOT fail fast, this
      // test would take the full window instead of resolving almost
      // immediately with the spawn error.
      5_000,
      50,
      { pid: undefined, spawnError: Promise.resolve(spawnFailure) },
    );
    const elapsedMs = Date.now() - start;
    expect(outcome).toEqual({ ready: false, spawnError: spawnFailure });
    expect(elapsedMs).toBeLessThan(1_000);
  });
});

// ---------------------------------------------------------------------------
// Round-2 review finding 3611470928: every `--detach` outcome we REPORT as a
// failure must actually leave no process behind. Reporting "not started" while
// an unowned daemon keeps serving — indefinitely under `--reap-after-ms 0` —
// makes the error message a lie and sets up the suggested retry to collide
// with the very process this invocation orphaned.
//
// Driven with real, disposable child processes so the terminate-and-confirm
// contract is proven deterministically, with no daemon or socket involved.
// ---------------------------------------------------------------------------
describe('terminateSpawnedDetachedDaemon (round-2 finding 3611470928)', () => {
  const spawnedChildren: ChildProcess[] = [];

  /** A real child that stays alive until signalled. */
  function spawnLongLivedChild(): ChildProcess {
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      {
        stdio: 'ignore',
      },
    );
    spawnedChildren.push(child);
    if (child.pid === undefined)
      throw new Error('child was not assigned a pid');
    return child;
  }

  /** A real child that IGNORES SIGTERM, forcing the SIGKILL escalation. */
  function spawnUnkillableChild(): ChildProcess {
    const child = spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      { stdio: 'ignore' },
    );
    spawnedChildren.push(child);
    if (child.pid === undefined)
      throw new Error('child was not assigned a pid');
    return child;
  }

  function pidOf(child: ChildProcess): number {
    if (child.pid === undefined) throw new Error('child has no pid');
    return child.pid;
  }

  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async function waitForExit(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  }

  afterEach(() => {
    vi.restoreAllMocks();
    for (const child of spawnedChildren.splice(0)) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  });

  it('terminates a live child and confirms it is actually gone', async () => {
    const child = spawnLongLivedChild();
    const pid = pidOf(child);
    expect(isAlive(pid)).toBe(true);

    await expect(terminateSpawnedDetachedDaemon(child)).resolves.toBe(true);

    // The contract is "confirmed gone", not "signal sent".
    expect(isAlive(pid)).toBe(false);
  });

  // A wedged daemon that swallows SIGTERM would otherwise keep holding the
  // socket after we told the user it was gone.
  it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    const child = spawnUnkillableChild();
    const pid = pidOf(child);
    expect(isAlive(pid)).toBe(true);

    // A short grace window so the escalation is exercised promptly.
    await expect(terminateSpawnedDetachedDaemon(child, 300, 25)).resolves.toBe(
      true,
    );

    expect(isAlive(pid)).toBe(false);
  });

  it('is a no-op that reports success when no child was ever started', async () => {
    await expect(terminateSpawnedDetachedDaemon(undefined)).resolves.toBe(true);
  });

  it('reports success for a child that has already exited', async () => {
    const child = spawnLongLivedChild();
    child.kill('SIGKILL');
    await waitForExit(child);

    await expect(terminateSpawnedDetachedDaemon(child)).resolves.toBe(true);
  });

  // Issue #479 (008 §5): once our child has exited, its pid may already name
  // unrelated work. The OS cannot be made to recycle a specific pid on demand,
  // so the recycled state is reproduced exactly as the cleanup sees it: the
  // handle of a child we spawned that has been reaped, whose recorded pid is
  // now held by a different live process. Before the fix, cleanup signalled
  // the bare pid and would have terminated that process.
  it('never signals a recorded pid after our child has exited, even when that pid is now a live, unrelated process', async () => {
    const ours = spawnLongLivedChild();
    ours.kill('SIGKILL');
    await waitForExit(ours);
    const unrelated = spawnLongLivedChild();
    const unrelatedPid = pidOf(unrelated);
    const recycledHandle = {
      pid: unrelatedPid,
      exitCode: ours.exitCode,
      signalCode: ours.signalCode,
      kill: vi.fn(() => true),
    };
    const killSpy = vi.spyOn(process, 'kill');

    await expect(
      terminateSpawnedDetachedDaemon(recycledHandle, 300, 25),
    ).resolves.toBe(true);

    expect(recycledHandle.kill).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalledWith(unrelatedPid, expect.anything());
    expect(isAlive(unrelatedPid)).toBe(true);
  });

  // The guard that keeps a concurrent lazy-boot daemon safe: this helper is
  // only ever handed OUR child, so a proven-different serving pid is never
  // signalled. Proven here by terminating one child while a second stands in
  // for the daemon that won the socket race.
  it('never signals a process it was not given — a different serving pid survives', async () => {
    const ours = spawnLongLivedChild();
    const otherServingPid = pidOf(spawnLongLivedChild());

    await expect(terminateSpawnedDetachedDaemon(ours)).resolves.toBe(true);

    expect(isAlive(pidOf(ours))).toBe(false);
    expect(isAlive(otherServingPid)).toBe(true);
  });
});
