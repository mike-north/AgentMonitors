import { EventEmitter } from 'node:events';
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  acquireStartupLock,
  daemonAvailable,
  daemonProcessAlive,
  releaseStartupLock,
} from './daemon-ipc.js';
import { spawnDetachedDaemon } from './detached-spawn.js';
import { readLocalState, writeLocalState } from './local-state.js';
import {
  bootWorkspaceDaemon,
  type WorkspaceBootRequest,
} from './workspace-daemon-boot.js';
import {
  recordWorkspaceDaemon,
  recordWorkspaceSession,
} from './workspace-daemon-record.js';
import { writeCodexSessionEndMarker } from './codex-session-end-marker.js';
import { runCodexHook } from './codex-hook-deadline.js';
import { runLoop } from './commands/daemon.js';

vi.mock('./daemon-ipc.js', async (original) => ({
  ...(await original<typeof import('./daemon-ipc.js')>()),
  daemonAvailable: vi.fn(),
  daemonProcessAlive: vi.fn(() => true),
}));
vi.mock('./detached-spawn.js', () => ({ spawnDetachedDaemon: vi.fn() }));

let root: string;
let socket: string;
let db: string;
let child: EventEmitter;
const request: WorkspaceBootRequest = {
  host: 'codex',
  hostSessionId: 'session',
};
const boot = () => bootWorkspaceDaemon(root, socket, request, () => undefined);

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(path.join(tmpdir(), 'boot-'));
  socket = path.join(root, 's');
  db = path.join(root, 'actual.db');
  vi.stubEnv('XDG_DATA_HOME', path.join(root, 'data'));
  writeFileSync(db, '');
  writeLocalState(root, { enabled: true, socket });
  recordWorkspaceDaemon({ workspacePath: root, socket, db });
  recordWorkspaceSession(root, socket, request, 1);
  child = new EventEmitter();
  vi.mocked(daemonAvailable).mockResolvedValue(false);
  vi.mocked(daemonProcessAlive).mockReturnValue(true);
  vi.mocked(spawnDetachedDaemon).mockReturnValue({
    pid: 4242,
    child,
  } as ReturnType<typeof spawnDetachedDaemon>);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('uses the database observed by the serving daemon even when configuration omits it', async () => {
  expect(await runCodexHook(boot)).toBe('starting');
  expect(spawnDetachedDaemon).toHaveBeenCalledWith(
    expect.objectContaining({ db, socket }),
  );
});

it('refuses a replacement file at the same database pathname', async () => {
  const other = path.join(root, 'other');
  writeFileSync(other, '');
  rmSync(db);
  renameSync(other, db);
  expect(await boot()).toBe('unavailable');
  expect(spawnDetachedDaemon).not.toHaveBeenCalled();
});

it.each(['disabled', 'socket', 'db'])(
  'rechecks a workspace changed while probing (%s)',
  async (change) => {
    vi.mocked(daemonAvailable).mockImplementationOnce(async () => {
      const state = readLocalState(root);
      writeLocalState(
        root,
        change === 'disabled'
          ? { ...state, enabled: false }
          : { ...state, [change]: path.join(root, 'replacement') },
      );
      return false;
    });
    await boot();
    expect(spawnDetachedDaemon).not.toHaveBeenCalled();
  },
);

it('refuses a copied coordination file in another workspace', async () => {
  const copy = path.join(root, 'copy');
  writeLocalState(copy, { enabled: true, socket, db });
  await expect(
    bootWorkspaceDaemon(copy, socket, request, () => undefined),
  ).resolves.toBe('unavailable');
  expect(spawnDetachedDaemon).not.toHaveBeenCalled();
});

it('allows initial SessionStart on an unclaimed custom socket with an explicit workspace database', async () => {
  const alternate = path.join(
    path.dirname(root),
    `${path.basename(root)}.sock`,
  );
  writeLocalState(root, { enabled: true, socket: alternate, db });
  const start = () =>
    bootWorkspaceDaemon(
      root,
      alternate,
      { ...request, startedAt: Date.now() },
      () => undefined,
    );
  expect(await runCodexHook(start)).toBe('starting');
  expect(spawnDetachedDaemon).toHaveBeenCalledWith(
    expect.objectContaining({ socket: alternate, db }),
  );
});

it('refuses SessionStart on a socket owned by another workspace even with a local database', async () => {
  const copy = path.join(root, 'copy');
  writeLocalState(copy, {
    enabled: true,
    socket,
    db: path.join(copy, 'own.db'),
  });
  const start = { ...request, startedAt: Date.now() };
  await expect(
    bootWorkspaceDaemon(copy, socket, start, () => undefined),
  ).resolves.toBe('unavailable');
  expect(spawnDetachedDaemon).not.toHaveBeenCalled();
});

it('refuses a late delivery after SessionEnd', async () => {
  writeCodexSessionEndMarker(root, request.hostSessionId, 2);
  expect(await boot()).toBe('ineligible');
  expect(spawnDetachedDaemon).not.toHaveBeenCalled();
  expect(daemonAvailable).not.toHaveBeenCalled();
});

it('shares an in-progress bootstrap and fails fast with backoff after child exit', async () => {
  expect(await Promise.all([runCodexHook(boot), runCodexHook(boot)])).toEqual([
    'starting',
    'starting',
  ]);
  expect(spawnDetachedDaemon).toHaveBeenCalledOnce();
  const waiting = boot();
  await vi.waitFor(() => expect(daemonAvailable).toHaveBeenCalledTimes(4));
  child.emit('exit', 1);
  await expect(waiting).resolves.toBe('unavailable');
  await expect(boot()).resolves.toBe('unavailable');
  expect(spawnDetachedDaemon).toHaveBeenCalledOnce();
}, 2_000);

it('rejects another daemon before opening the workspace database under the socket lock', async () => {
  const unopened = path.join(root, 'unopened.db');
  expect(acquireStartupLock(socket)).toBe(true);
  try {
    await expect(runLoop(root, root, 100, socket, 0, unopened)).rejects.toThrow(
      'already running or starting',
    );
    expect(() => readFileSync(unopened)).toThrow(
      expect.objectContaining({ code: 'ENOENT' }),
    );
  } finally {
    releaseStartupLock(socket);
  }
});
