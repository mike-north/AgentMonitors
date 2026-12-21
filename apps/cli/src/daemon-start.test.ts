/** Start-or-join follows 002 §10.8's start-attempt rules. */
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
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
    expect(startBackoff([attempt('failed', now)], now)).toEqual({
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
