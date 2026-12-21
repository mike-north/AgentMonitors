/** Start-or-join follows 002 §10.8's start-attempt rules. */
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LAUNCH_READY_MS,
  readStartAttempts,
  resolveStartTarget,
  START_RECORD_LIMIT,
  startBackoff,
  startOrJoinDaemon,
  startRecordPaths,
  type DaemonStartDeps,
  type DaemonStartTarget,
  type StartAttempt,
} from './daemon-start.js';
import { resolveSocketPath } from './daemon-ipc.js';
import type { SpawnedDaemon } from './detached-spawn.js';
import { workspacePaths } from './workspace-paths.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function target(): DaemonStartTarget {
  const dir = mkdtempSync(path.join(tmpdir(), 'am-start-'));
  dirs.push(dir);
  return {
    workspacePath: dir,
    socket: path.join(dir, 'd.sock'),
    db: path.join(dir, 'state.db'),
    monitorsDir: path.join(dir, 'monitors'),
  };
}

/** A daemon that becomes ready after `readyAfter` pings, or exits. */
function fakeDaemon(options: { readyAfter?: number; exitCode?: number } = {}) {
  let pings = 0;
  let spawned = 0;
  let child: EventEmitter | undefined;
  let clock = 1_000_000;
  const deps: Partial<DaemonStartDeps> = {
    socketAccepts: () => Promise.resolve(false),
    servingPid: () => Promise.resolve(1),
    ping: () => {
      pings++;
      return Promise.resolve(
        spawned > 0 &&
          options.readyAfter !== undefined &&
          pings > options.readyAfter,
      );
    },
    spawn: () => {
      spawned++;
      child = new EventEmitter();
      if (options.exitCode !== undefined) {
        const exited = child;
        setImmediate(() => exited.emit('exit', options.exitCode, null));
      }
      return {
        pid: 1,
        child,
        spawnError: new Promise(() => undefined),
      } as unknown as SpawnedDaemon;
    },
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return new Promise((resolve) => setImmediate(resolve));
    },
  };
  return {
    deps,
    spawned: () => spawned,
    setClock: (value: number) => {
      clock = value;
    },
  };
}

const attempt = (
  outcome: StartAttempt['outcome'],
  at: number,
): StartAttempt => ({
  at,
  pid: 1,
  cliVersion: '0.0.0',
  origin: 'hook',
  outcome,
});

describe('start-attempt backoff', () => {
  it('doubles from 5 s after consecutive failures and caps at 10 min', () => {
    const now = 100_000_000;
    expect(startBackoff([attempt('failed', now)], now)).toMatchObject({
      failures: 1,
      until: now + 5_000,
    });
    expect(
      startBackoff([attempt('failed', now), attempt('timed-out', now)], now)
        ?.until,
    ).toBe(now + 10_000);
    const many = Array.from({ length: 10 }, () => attempt('failed', now));
    expect(startBackoff(many, now)?.until).toBe(now + 600_000);
  });

  it('resets after a started attempt and expires on time', () => {
    const now = 100_000_000;
    expect(
      startBackoff([attempt('failed', now), attempt('started', now)], now),
    ).toBeUndefined();
    expect(startBackoff([attempt('failed', now - 5_001)], now)).toBeUndefined();
  });

  it('treats a backoff end far in the future as 10 minutes from now', () => {
    const now = 100_000_000;
    // The clock stepped back an hour after the failure.
    expect(startBackoff([attempt('failed', now + 3_600_000)], now)?.until).toBe(
      now + 600_000,
    );
  });
});

describe('startOrJoinDaemon', () => {
  it('starts once, records started, and reports ready', async () => {
    const t = target();
    const daemon = fakeDaemon({ readyAfter: 2 });
    await expect(startOrJoinDaemon(t, { deps: daemon.deps })).resolves.toEqual({
      status: 'ready',
      started: true,
    });
    expect(daemon.spawned()).toBe(1);
    expect(readStartAttempts(t.socket).map((a) => a.outcome)).toEqual([
      'started',
    ]);
  });

  it('records a daemon that exits before it is ready as failed', async () => {
    const t = target();
    const daemon = fakeDaemon({ exitCode: 3 });
    const result = await startOrJoinDaemon(t, { deps: daemon.deps });
    expect(result).toMatchObject({ status: 'failed' });
    expect(result.status !== 'ready' && result.message).toContain(
      'exited with code 3',
    );
    expect(readStartAttempts(t.socket)).toMatchObject([
      { outcome: 'failed', exitCode: 3 },
    ]);
  });

  it('records a daemon that never answers as timed out, and is uncertain', async () => {
    const t = target();
    const daemon = fakeDaemon();
    await expect(
      startOrJoinDaemon(t, { deps: daemon.deps }),
    ).resolves.toMatchObject({ status: 'uncertain' });
    expect(readStartAttempts(t.socket).map((a) => a.outcome)).toEqual([
      'timed-out',
    ]);
  });

  it('does not spawn during a backoff, and spawns again after it', async () => {
    const t = target();
    const daemon = fakeDaemon({ exitCode: 1 });
    await startOrJoinDaemon(t, { deps: daemon.deps });
    const result = await startOrJoinDaemon(t, { deps: daemon.deps });
    expect(result).toMatchObject({ status: 'backoff' });
    expect(result.status !== 'ready' && result.message).toContain(
      'agentmonitors doctor',
    );
    expect(daemon.spawned()).toBe(1);

    const failedAt = readStartAttempts(t.socket)[0]?.at ?? 0;
    daemon.setClock(failedAt + 5_001);
    await startOrJoinDaemon(t, { deps: daemon.deps });
    expect(daemon.spawned()).toBe(2);
  });

  it('keeps exactly the latest attempts', async () => {
    const t = target();
    const daemon = fakeDaemon({ exitCode: 1 });
    for (let index = 0; index < START_RECORD_LIMIT + 3; index++) {
      daemon.setClock(10_000_000_000 * (index + 1));
      await startOrJoinDaemon(t, { deps: daemon.deps });
    }
    const attempts = readStartAttempts(t.socket);
    expect(attempts).toHaveLength(START_RECORD_LIMIT);
    // The oldest attempts were dropped first.
    expect(attempts[0]?.at).toBeGreaterThanOrEqual(10_000_000_000 * 4);
    expect(attempts.at(-1)?.at).toBeGreaterThanOrEqual(
      10_000_000_000 * (START_RECORD_LIMIT + 3),
    );
  });

  it('joins a live starter without spawning and reports pending', async () => {
    const t = target();
    const { lock } = startRecordPaths(t.socket);
    mkdirSync(lock);
    writeFileSync(
      path.join(lock, 'owner-live'),
      JSON.stringify({ pid: process.pid, start: null, acquiredAt: Date.now() }),
    );
    const daemon = fakeDaemon();
    await expect(
      startOrJoinDaemon(t, {
        deps: { ...daemon.deps, now: Date.now },
        joinWaitMs: 50,
      }),
    ).resolves.toMatchObject({ status: 'pending' });
    expect(daemon.spawned()).toBe(0);
    expect(readStartAttempts(t.socket)).toEqual([]);
  });

  it('admits one spawn among concurrent starters; waiters write nothing', async () => {
    const t = target();
    let spawned = 0;
    let ready = false;
    const deps: Partial<DaemonStartDeps> = {
      socketAccepts: () => Promise.resolve(false),
      servingPid: () => Promise.resolve(1),
      ping: () => Promise.resolve(ready),
      spawn: () => {
        spawned++;
        setTimeout(() => {
          ready = true;
        }, 50);
        return {
          pid: 1,
          child: new EventEmitter(),
          spawnError: new Promise(() => undefined),
        } as unknown as SpawnedDaemon;
      },
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => startOrJoinDaemon(t, { deps })),
    );
    expect(spawned).toBe(1);
    expect(results.every((result) => result.status === 'ready')).toBe(true);
    expect(readStartAttempts(t.socket).map((a) => a.outcome)).toEqual([
      'started',
    ]);
  });

  it('does not start beside a socket that accepts but does not answer', async () => {
    const t = target();
    const daemon = fakeDaemon();
    const result = await startOrJoinDaemon(t, {
      deps: { ...daemon.deps, socketAccepts: () => Promise.resolve(true) },
    });
    expect(result).toMatchObject({ status: 'uncertain' });
    expect(daemon.spawned()).toBe(0);
  });

  it('is ready when a socket that accepted answers the second ping', async () => {
    const t = target();
    const daemon = fakeDaemon();
    // The caller's ping already failed; the daemon answers by the next one.
    const ping = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    const result = await startOrJoinDaemon(t, {
      deps: {
        ...daemon.deps,
        ping,
        socketAccepts: () => Promise.resolve(true),
      },
    });
    expect(result).toEqual({ status: 'ready', started: false });
    expect(daemon.spawned()).toBe(0);
  });

  it('hands a needed start to a detached starter', async () => {
    const t = target();
    const daemon = fakeDaemon();
    const detach = vi.fn();
    await expect(
      startOrJoinDaemon(t, { deps: daemon.deps, detach }),
    ).resolves.toMatchObject({ status: 'pending' });
    expect(detach).toHaveBeenCalledTimes(1);
    expect(daemon.spawned()).toBe(0);
  });

  it('writes an owner-only record', async () => {
    const t = target();
    await startOrJoinDaemon(t, { deps: fakeDaemon({ readyAfter: 0 }).deps });
    const record = startRecordPaths(t.socket).record;
    expect(JSON.parse(readFileSync(record, 'utf8'))).toMatchObject({
      version: 1,
    });
  });
});

describe('resolveStartTarget', () => {
  it('lets a delivery hook restart only the derived default endpoint', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'am-ws-'));
    dirs.push(dir);
    vi.stubEnv('XDG_DATA_HOME', path.join(dir, 'data'));
    vi.stubEnv('AGENTMONITORS_DB', '');
    vi.stubEnv('AGENTMONITORS_SOCKET', '');
    const workspace = path.join(dir, 'ws');
    const paths = workspacePaths(workspace);
    // Session start persists the resolved socket, as hooks read it.
    const defaults = { ...paths, socket: resolveSocketPath(paths.socket) };
    const state = { enabled: true, socket: defaults.socket, db: defaults.db };
    expect(
      resolveStartTarget(workspace, state, defaults.socket, 'delivery'),
    ).toMatchObject({ socket: defaults.socket, db: defaults.db });

    const custom = path.join(dir, "it's.sock");
    const refused = resolveStartTarget(
      workspace,
      { ...state, socket: custom },
      custom,
      'delivery',
    );
    expect(refused).toEqual({
      refused: expect.stringContaining(
        `agentmonitors daemon run --detach --workspace '${workspace}' --socket '${dir}/it'\\''s.sock'`,
      ),
    });
    expect(
      'refused' in
        resolveStartTarget(
          workspace,
          state,
          defaults.socket,
          'delivery',
          defaults.socket,
        ),
    ).toBe(true);
    // SessionStart keeps starting the configured endpoint.
    expect(
      resolveStartTarget(
        workspace,
        { ...state, socket: custom },
        custom,
        'session-start',
      ),
    ).toMatchObject({ socket: custom });
  });
});

function spawnWith(
  deps: Partial<DaemonStartDeps>,
  options: Parameters<DaemonStartDeps['spawn']>[0],
): SpawnedDaemon {
  if (!deps.spawn) throw new Error('fake daemon has no spawn');
  return deps.spawn(options);
}

/** A clock and probes for a hook that hands its start to a detached child. */
function detachedHook() {
  let clock = 1_000_000;
  let launches = 0;
  let latest = '';
  const deps: Partial<DaemonStartDeps> = {
    socketAccepts: () => Promise.resolve(false),
    ping: () => Promise.resolve(false),
    now: () => clock,
  };
  return {
    run: (t: DaemonStartTarget) =>
      startOrJoinDaemon(t, {
        deps,
        detach: (launchId) => {
          launches++;
          latest = launchId;
        },
      }),
    launches: () => launches,
    launchId: () => latest,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('launches that never reach the spawn lock (#794)', () => {
  it('launches once while a child is within its readiness window', async () => {
    const t = target();
    const hook = detachedHook();
    await hook.run(t);
    hook.advance(LAUNCH_READY_MS - 1);
    await expect(hook.run(t)).resolves.toMatchObject({ status: 'pending' });
    expect(hook.launches()).toBe(1);
    expect(readStartAttempts(t.socket)).toEqual([]);
  });

  it('counts a stalled launch as a failed start and applies backoff', async () => {
    const t = target();
    const hook = detachedHook();
    const statuses: string[] = [];
    // Every child stalls before the lock; a prompt arrives each window.
    for (let prompt = 0; prompt < 5; prompt++) {
      if (prompt > 0) hook.advance(LAUNCH_READY_MS + 1);
      statuses.push((await hook.run(t)).status);
    }
    expect(hook.launches()).toBeLessThan(5);
    expect(statuses).toContain('backoff');
    expect(readStartAttempts(t.socket).map((a) => a.outcome)).toContain(
      'timed-out',
    );
    // Inside the backoff no further child is launched.
    const before = hook.launches();
    const result = await hook.run(t);
    expect(result.status).toBe('backoff');
    expect(hook.launches()).toBe(before);
  });

  it('clears the launch when a starter reaches the lock', async () => {
    const t = target();
    const hook = detachedHook();
    await hook.run(t);
    const daemon = fakeDaemon({ readyAfter: 0 });
    await startOrJoinDaemon(t, { deps: daemon.deps });
    expect(
      JSON.parse(readFileSync(startRecordPaths(t.socket).record, 'utf8')),
    ).not.toHaveProperty('launch');
    hook.advance(LAUNCH_READY_MS * 3);
    await hook.run(t);
    expect(readStartAttempts(t.socket).map((a) => a.outcome)).toEqual([
      'started',
    ]);
  });
});

describe('clock steps and slow launches', () => {
  it('expires a launch dated in the future by a backward clock step', async () => {
    const t = target();
    const hook = detachedHook();
    await hook.run(t);
    hook.advance(-3_600_000);
    await expect(hook.run(t)).resolves.toMatchObject({ status: 'backoff' });
    expect(readStartAttempts(t.socket)).toMatchObject([
      { outcome: 'timed-out' },
    ]);
  });

  it('lets a slow launched starter spawn despite its own lateness', async () => {
    const t = target();
    const hook = detachedHook();
    await hook.run(t);
    const launchId = hook.launchId();
    hook.advance(LAUNCH_READY_MS + 1);
    await expect(hook.run(t)).resolves.toMatchObject({ status: 'backoff' });
    const daemon = fakeDaemon({ readyAfter: 1 });
    daemon.setClock(hook.now());
    await expect(
      startOrJoinDaemon(t, { deps: daemon.deps, launchId }),
    ).resolves.toEqual({ status: 'ready', started: true });
    expect(readStartAttempts(t.socket).map((a) => a.outcome)).toEqual([
      'started',
    ]);
  });

  it('keeps the backoff for a starter whose launch did not cause it', async () => {
    const t = target();
    const daemon = fakeDaemon({ exitCode: 1 });
    await startOrJoinDaemon(t, { deps: daemon.deps });
    await expect(
      startOrJoinDaemon(t, { deps: daemon.deps, launchId: 'another' }),
    ).resolves.toMatchObject({ status: 'backoff' });
    expect(daemon.spawned()).toBe(1);
  });

  it('waits for the lock when the launched starter loses it to a hook', async () => {
    const t = target();
    const { lock } = startRecordPaths(t.socket);
    mkdirSync(lock);
    writeFileSync(
      path.join(lock, 'owner-live'),
      JSON.stringify({ pid: process.pid, start: null, acquiredAt: Date.now() }),
    );
    const daemon = fakeDaemon({ readyAfter: 2 });
    let sleeps = 0;
    const result = await startOrJoinDaemon(t, {
      launchId: 'mine',
      deps: {
        ...daemon.deps,
        sleep: (ms) => {
          // The hook releases the lock while the starter waits.
          if (++sleeps === 1) rmSync(lock, { recursive: true, force: true });
          return daemon.deps.sleep?.(ms) ?? Promise.resolve();
        },
      },
    });
    expect(result).toEqual({ status: 'ready', started: true });
    expect(daemon.spawned()).toBe(1);
  });
});

describe('a serving daemon ends the run of failures', () => {
  it('restarts the count when another starter serves', async () => {
    const t = target();
    const daemon = fakeDaemon({ exitCode: 1 });
    await startOrJoinDaemon(t, { deps: daemon.deps });
    await expect(
      startOrJoinDaemon(t, {
        deps: {
          ...daemon.deps,
          socketAccepts: () => Promise.resolve(true),
          ping: () => Promise.resolve(true),
        },
      }),
    ).resolves.toEqual({ status: 'ready', started: false });
    expect(
      startBackoff(readStartAttempts(t.socket), 1_000_000),
    ).toBeUndefined();
    expect(readStartAttempts(t.socket)).toMatchObject([
      { outcome: 'failed', served: true },
    ]);
  });

  it('does not claim a daemon that does not report the child pid', async () => {
    const t = target();
    const daemon = fakeDaemon({ readyAfter: 0 });
    await expect(
      startOrJoinDaemon(t, {
        deps: {
          ...daemon.deps,
          servingPid: () => Promise.resolve(undefined),
        },
      }),
    ).resolves.toEqual({ status: 'ready', started: false });
    expect(readStartAttempts(t.socket)).toEqual([]);
  });

  it('names the restart command in the backoff notice', async () => {
    const t = target();
    const daemon = fakeDaemon({ exitCode: 1 });
    await startOrJoinDaemon(t, { deps: daemon.deps });
    const result = await startOrJoinDaemon(t, { deps: daemon.deps });
    expect(result.status !== 'ready' && result.message).toContain(
      `agentmonitors daemon run --detach --workspace '${t.workspacePath}' --socket '${t.socket}'`,
    );
  });
});

describe('contention is not a failed start (#813)', () => {
  it('does not record a failure when another daemon binds first', async () => {
    const t = target();
    let spawned = false;
    const daemon = fakeDaemon({ exitCode: 1 });
    const result = await startOrJoinDaemon(t, {
      deps: {
        ...daemon.deps,
        // Our child lost the bind; another starter's daemon (pid 99) answers.
        ping: () => Promise.resolve(spawned),
        servingPid: () => Promise.resolve(99),
        spawn: (options) => {
          spawned = true;
          return spawnWith(daemon.deps, options);
        },
      },
    });
    expect(result).toEqual({ status: 'ready', started: false });
    expect(readStartAttempts(t.socket)).toEqual([]);
  });

  it('does not record a failure when the winner has not answered yet', async () => {
    const t = target();
    const daemon = fakeDaemon({ exitCode: 1 });
    let spawned = false;
    const result = await startOrJoinDaemon(t, {
      deps: {
        ...daemon.deps,
        socketAccepts: () => Promise.resolve(spawned),
        spawn: (options) => {
          spawned = true;
          return spawnWith(daemon.deps, options);
        },
      },
    });
    expect(result).toMatchObject({ status: 'uncertain' });
    expect(readStartAttempts(t.socket)).toEqual([]);
    const next = await startOrJoinDaemon(t, {
      deps: { ...daemon.deps, socketAccepts: () => Promise.resolve(false) },
    });
    expect(next.status).toBe('failed');
  });

  it('does not launch beside a starter that holds the spawn lock', async () => {
    const t = target();
    const { lock } = startRecordPaths(t.socket);
    mkdirSync(lock);
    writeFileSync(
      path.join(lock, 'owner-live'),
      JSON.stringify({ pid: process.pid, start: null, acquiredAt: Date.now() }),
    );
    const hook = detachedHook();
    await expect(hook.run(t)).resolves.toMatchObject({ status: 'pending' });
    expect(hook.launches()).toBe(0);
    expect(readStartAttempts(t.socket)).toEqual([]);
  });
});

describe('backoff deadlines (#814)', () => {
  const HOUR = 3_600_000;
  it('stores the retry deadline with the attempt', async () => {
    const t = target();
    const daemon = fakeDaemon({ exitCode: 1 });
    await startOrJoinDaemon(t, { deps: daemon.deps });
    const [failed] = readStartAttempts(t.socket);
    expect(failed?.nextAttemptAt).toBe((failed?.at ?? 0) + 5_000);
  });

  it('keeps one fixed end after the clock steps back', async () => {
    const t = target();
    const daemon = fakeDaemon({ exitCode: 1 });
    await startOrJoinDaemon(t, { deps: daemon.deps });
    const failedAt = readStartAttempts(t.socket)[0]?.at ?? 0;
    // Failures piled up, then the clock moved back an hour.
    const record = startRecordPaths(t.socket).record;
    const parsed = JSON.parse(readFileSync(record, 'utf8'));
    parsed.attempts[0].at = failedAt + HOUR;
    parsed.attempts[0].nextAttemptAt = failedAt + HOUR + 600_000;
    writeFileSync(record, JSON.stringify(parsed));
    const ends: number[] = [];
    for (let minute = 0; minute < 3; minute++) {
      daemon.setClock(failedAt + minute * 60_000);
      const result = await startOrJoinDaemon(t, { deps: daemon.deps });
      expect(result.status).toBe('backoff');
      ends.push(readStartAttempts(t.socket)[0]?.nextAttemptAt ?? 0);
    }
    expect(new Set(ends).size).toBe(1);
    expect(ends[0]).toBe(failedAt + 600_000);
    daemon.setClock(failedAt + 600_001);
    await startOrJoinDaemon(t, { deps: daemon.deps });
    expect(daemon.spawned()).toBe(2);
  });

  it('ignores a stored deadline that has passed', () => {
    const now = 100_000_000;
    expect(
      startBackoff(
        [{ ...attempt('failed', now), nextAttemptAt: now - 1 }],
        now,
      ),
    ).toBeUndefined();
  });

  it('shares one history across data roots and aliases of an endpoint', async () => {
    const shared = target();
    const other = target();
    const alias = path.join(other.workspacePath, 'alias');
    symlinkSync(path.dirname(shared.socket), alias);
    const viaAlias = {
      ...other,
      socket: path.join(alias, path.basename(shared.socket)),
    };
    const daemon = fakeDaemon({ exitCode: 1 });
    await startOrJoinDaemon(shared, { deps: daemon.deps });
    const result = await startOrJoinDaemon(viaAlias, { deps: daemon.deps });
    expect(result.status).toBe('backoff');
    expect(daemon.spawned()).toBe(1);
    expect(startRecordPaths(viaAlias.socket)).toEqual(
      startRecordPaths(shared.socket),
    );
  });
});
