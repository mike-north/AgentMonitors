import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  acquireStartupLock,
  daemonAvailable,
  createDaemonServer,
  daemonProcessAlive,
  releaseStartupLock,
  lockPath,
  resolveSocketPath,
  socketFileIdentity,
} from './daemon-ipc.js';
import { spawnDetachedDaemon } from './detached-spawn.js';
import { readLocalState, writeLocalState } from './local-state.js';
import {
  authorizedWorkspaceBoot,
  bootWorkspaceDaemon,
  workspaceDaemonBinding,
  type WorkspaceBootRequest,
} from './workspace-daemon-boot.js';
import {
  databaseIdentity,
  writeWorkspaceRecord,
  workspaceRecordPath,
  recordWorkspaceSession,
} from './workspace-daemon-record.js';
import { writeCodexSessionEndMarker } from './codex-session-end-marker.js';
import { runCodexHook } from './codex-hook-deadline.js';
import { daemonCommand, runLoop } from './commands/daemon.js';
import { hookCommand } from './commands/hook.js';
import * as hookPayload from './hook-payload.js';
import { workspacePaths } from './workspace-paths.js';
import { deliveryOutageMessage } from './delivery-outage.js';

vi.mock('@agentmonitors/core', async (original) => {
  const core = await original<typeof import('@agentmonitors/core')>();
  return {
    ...core,
    readProcessStartIdentity: (pid: number) =>
      pid === 4242 ? 'child-start' : core.readProcessStartIdentity(pid),
  };
});
vi.mock('./daemon-ipc.js', async (original) => ({
  ...(await original<typeof import('./daemon-ipc.js')>()),
  daemonAvailable: vi.fn(),
  probeSocket: vi.fn().mockResolvedValue(false),
  socketFileIdentity: vi.fn(() => 'original-socket'),
  createDaemonServer: vi.fn(),
  daemonProcessAlive: vi.fn(() => true),
}));
vi.mock('./detached-spawn.js', () => ({ spawnDetachedDaemon: vi.fn() }));

let root: string;
let data: string;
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
  data = path.join(tmpdir(), 'd');
  vi.stubEnv('XDG_DATA_HOME', data);
  const paths = workspacePaths(root);
  socket = resolveSocketPath(paths.socket);
  db = paths.db;
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(db, '');
  writeLocalState(root, { enabled: true, socket, db });
  recordWorkspaceSession(root, socket, request, 1, false, {
    id: 'runtime-session',
    adapter: 'codex',
    hostSessionId: request.hostSessionId,
    workspacePath: root,
    endpoint: {
      workspacePath: root,
      db,
      defaultDatabase: databaseIdentity(db),
      defaultSocket: 'original-socket',
      monitorsDir: path.join(root, '.claude', 'monitors'),
    },
  });
  child = new EventEmitter();
  vi.mocked(daemonAvailable).mockResolvedValue(false);
  vi.mocked(socketFileIdentity).mockReturnValue('original-socket');
  vi.mocked(daemonProcessAlive).mockReturnValue(true);
  vi.mocked(spawnDetachedDaemon).mockReturnValue({
    pid: 4242,
    child,
  } as ReturnType<typeof spawnDetachedDaemon>);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

it('starts on the verified derived database', async () => {
  expect(await runCodexHook(boot)).toBe('starting');
  expect(spawnDetachedDaemon).toHaveBeenCalledWith(
    expect.objectContaining({ db, socket }),
  );
});

it('refuses a replacement file at the same database pathname', async () => {
  const other = path.join(path.dirname(db), 'other');
  writeFileSync(other, '');
  rmSync(db);
  renameSync(other, db);
  expect(await boot()).toBe('unavailable');
  expect(spawnDetachedDaemon).not.toHaveBeenCalled();
});

it('refuses an unverified replacement on the default socket and gives a restart command', async () => {
  vi.mocked(socketFileIdentity).mockReturnValue('replacement-socket');
  expect(await boot()).toBe('unavailable');
  expect(spawnDetachedDaemon).not.toHaveBeenCalled();
  const monitors = path.join(root, '.claude', 'monitors');
  const message = deliveryOutageMessage(root, socket, request);
  expect(message).toContain(
    `AGENTMONITORS_DB='${db}' agentmonitors doctor --workspace '${root}' --socket '${socket}' --dir '${monitors}'`,
  );
  expect(message).toContain(
    `XDG_DATA_HOME='${data}' AGENTMONITORS_SOCKET='' AGENTMONITORS_DB='' agentmonitors daemon run --detach --workspace '${root}' '${monitors}'`,
  );
});

it('starts the default endpoint from a shell with endpoint overrides', async () => {
  writeLocalState(root, { enabled: true });
  const notice = deliveryOutageMessage(root, socket, request);
  const restart = notice
    .split('`')
    .find((part) => part.includes('agentmonitors daemon run '));
  if (!restart) throw new Error('Missing restart command');
  const capture =
    'agentmonitors() { printf "%s\\000" "$XDG_DATA_HOME" "$AGENTMONITORS_SOCKET" "$AGENTMONITORS_DB" "$@"; }';
  const { stdout } = await promisify(execFile)(
    '/bin/sh',
    ['-c', `${capture}\n${restart}`],
    {
      env: {
        ...process.env,
        XDG_DATA_HOME: path.join(root, 'other-data'),
        AGENTMONITORS_SOCKET: path.join(root, 'other.sock'),
        AGENTMONITORS_DB: path.join(root, 'other.db'),
      },
    },
  );
  const [dataRoot, socketOverride, dbOverride, command, ...args] = stdout
    .split('\0')
    .slice(0, -1);
  expect(command).toBe('daemon');
  vi.stubEnv('XDG_DATA_HOME', dataRoot);
  vi.stubEnv('AGENTMONITORS_SOCKET', socketOverride);
  vi.stubEnv('AGENTMONITORS_DB', dbOverride);
  vi.stubEnv('AGENTMONITORS_DEFAULT_ENDPOINT', '');
  vi.mocked(spawnDetachedDaemon).mockImplementationOnce(() => {
    throw new Error('test stop');
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const exitCode = process.exitCode;
  try {
    await daemonCommand.parseAsync(args, { from: 'user' });
    expect(spawnDetachedDaemon).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultEndpoint: true,
        workspacePath: root,
        socket,
        db,
      }),
    );
  } finally {
    error.mockRestore();
    process.exitCode = exitCode;
  }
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

it('starts with a database in an unrelated directory and gives its restart command during an outage', async ({
  onTestFinished,
}) => {
  const databaseDir = mkdtempSync(path.join(tmpdir(), 'custom-database-'));
  onTestFinished(() => rmSync(databaseDir, { recursive: true, force: true }));
  chmodSync(databaseDir, 0o755);
  const customDb = path.join(databaseDir, 'runtime.db');
  const monitorsDir = path.join(root, '.claude', 'monitors');
  const start = { ...request, startedAt: 10 };
  writeLocalState(root, { enabled: true, socket, db: customDb });

  await expect(
    runCodexHook(() =>
      bootWorkspaceDaemon(root, socket, start, () => undefined),
    ),
  ).resolves.toBe('starting');
  expect(spawnDetachedDaemon).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ workspacePath: root, socket, db: customDb }),
  );
  writeFileSync(customDb, '');
  expect(authorizedWorkspaceBoot(root, socket, start)?.db).toBe(customDb);
  recordWorkspaceSession(root, socket, request, start.startedAt, false, {
    id: 'runtime-session',
    adapter: 'codex',
    hostSessionId: request.hostSessionId,
    workspacePath: root,
    endpoint: { workspacePath: root, db: customDb, monitorsDir },
  });

  const payload = vi.spyOn(hookPayload, 'readHookPayload').mockResolvedValue({
    session_id: request.hostSessionId,
    cwd: root,
    hook_event_name: 'UserPromptSubmit',
  });
  let stdout = '';
  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk, callback) => {
      stdout += String(chunk);
      if (typeof callback === 'function') callback();
      return true;
    });
  try {
    await hookCommand.parseAsync(['deliver', '--host', 'codex'], {
      from: 'user',
    });
  } finally {
    payload.mockRestore();
    write.mockRestore();
  }
  expect(spawnDetachedDaemon).toHaveBeenCalledTimes(1);
  const notice = JSON.parse(stdout) as {
    hookSpecificOutput: { additionalContext: string };
  };
  expect(notice.hookSpecificOutput.additionalContext).toContain(
    `AGENTMONITORS_DB='${customDb}' agentmonitors doctor --workspace '${root}' --socket '${socket}' --dir '${monitorsDir}'`,
  );
  expect(notice.hookSpecificOutput.additionalContext).toContain(
    `AGENTMONITORS_DB='${customDb}' agentmonitors daemon run --detach --workspace '${root}' --socket '${socket}' '${monitorsDir}'`,
  );
});

it('starts with a configured socket and the derived database on SessionStart', async () => {
  const customSocket = resolveSocketPath(
    path.join(tmpdir(), 'configured.sock'),
  );
  writeLocalState(root, { enabled: true, socket: customSocket });
  const start = { ...request, startedAt: 10 };

  await expect(
    runCodexHook(() =>
      bootWorkspaceDaemon(root, customSocket, start, () => undefined),
    ),
  ).resolves.toBe('starting');
  expect(spawnDetachedDaemon).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ workspacePath: root, socket: customSocket, db }),
  );
});

it('keeps a foreign serving workspace in the notice without admitting recovery', async () => {
  const servingWorkspace = path.join(root, 'other-workspace');
  recordWorkspaceSession(root, socket, request, 2, false, {
    id: 'runtime-session',
    adapter: 'codex',
    hostSessionId: request.hostSessionId,
    workspacePath: root,
    endpoint: {
      workspacePath: servingWorkspace,
      db,
      defaultDatabase: databaseIdentity(db),
      defaultSocket: 'original-socket',
      monitorsDir: path.join(servingWorkspace, '.claude', 'monitors'),
    },
  });
  await expect(boot()).resolves.toBe('unavailable');
  expect(spawnDetachedDaemon).not.toHaveBeenCalled();
  expect(deliveryOutageMessage(root, socket, request)).toContain(
    `--workspace '${servingWorkspace}'`,
  );
});

it('refuses a custom database on the derived socket after a different listener replies', async () => {
  const customDb = path.join(root, "manual's.db");
  const monitors = path.join(root, '.claude', 'monitors');
  recordWorkspaceSession(root, socket, request, 1, false, {
    id: 'runtime-session',
    adapter: 'codex',
    hostSessionId: request.hostSessionId,
    workspacePath: root,
    endpoint: { workspacePath: root, db: customDb, monitorsDir: monitors },
  });
  expect(await boot()).toBe('unavailable');
  expect(spawnDetachedDaemon).not.toHaveBeenCalled();
  const notice = deliveryOutageMessage(root, socket, request);
  const quotedDb = customDb.replaceAll("'", "'\\''");
  expect(notice).toContain(
    `AGENTMONITORS_DB='${quotedDb}' agentmonitors doctor --workspace '${root}' --socket '${socket}' --dir '${monitors}'`,
  );
  expect(notice).toContain(
    `AGENTMONITORS_DB='${quotedDb}' agentmonitors daemon run --detach --workspace '${root}' --socket '${socket}' '${monitors}'`,
  );
  expect(notice).toContain('restart the session.');
});

it('keeps the serving paths in the notice after the workspace is rebound', () => {
  const servedSocket = path.join(root, "serving's socket");
  const servedDb = path.join(root, "serving's database");
  const servedMonitors = path.join(root, "serving's monitors");
  const servedWorkspace = path.join(root, "serving's workspace");
  recordWorkspaceSession(root, servedSocket, request, 2, false, {
    id: 'runtime-session',
    adapter: 'codex',
    hostSessionId: request.hostSessionId,
    workspacePath: root,
    endpoint: {
      workspacePath: servedWorkspace,
      db: servedDb,
      monitorsDir: servedMonitors,
    },
  });
  const newSocket = path.join(root, 'replacement.sock');
  writeLocalState(root, {
    enabled: true,
    socket: newSocket,
    db: path.join(root, 'replacement.db'),
  });
  const notice = deliveryOutageMessage(root, newSocket, request);
  const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  expect(notice).toContain(
    `AGENTMONITORS_DB=${quoted(servedDb)} agentmonitors doctor --workspace ${quoted(servedWorkspace)} --socket ${quoted(servedSocket)} --dir ${quoted(servedMonitors)}`,
  );
  expect(notice).toContain(
    `AGENTMONITORS_DB=${quoted(servedDb)} agentmonitors daemon run --detach --workspace ${quoted(servedWorkspace)} --socket ${quoted(servedSocket)} ${quoted(servedMonitors)}`,
  );
  expect(notice).not.toContain('replacement');
});

it('refuses an explicit override even when it names the derived socket', async () => {
  expect(
    await bootWorkspaceDaemon(
      root,
      socket,
      { ...request, overridden: true },
      () => undefined,
    ),
  ).toBe('unavailable');
  expect(spawnDetachedDaemon).not.toHaveBeenCalled();
});

it('does not expand a short custom socket alias during SessionStart', () => {
  const physical = path.join(root, 'x'.repeat(110));
  mkdirSync(physical);
  const alias = path.join(root, 'alias');
  symlinkSync(physical, alias, 'dir');
  const short = path.join(alias, 's');
  expect(
    workspaceDaemonBinding(root, { enabled: true, socket: short }).socket,
  ).toBe(short);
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

it('reaps a lock left by a different process that used the current PID', () => {
  const endpoint = path.join(root, 'lock-target');
  mkdirSync(lockPath(endpoint));
  const mismatched = Buffer.from('recycled-owner').toString('base64url');
  writeFileSync(
    path.join(
      lockPath(endpoint),
      `owner-${String(process.pid)}-c43c5aca-8224-4a98-ad85-9e707a3b1cda-${mismatched}`,
    ),
    '',
  );
  expect(acquireStartupLock(endpoint)).toBe(true);
  releaseStartupLock(endpoint);
});

it('honors backoff for a recycled launch PID and retries once it expires', async () => {
  const file = workspaceRecordPath(root, 'daemon-boot.json');
  const stale = {
    id: 'old-attempt',
    socket,
    db,
    owner: { pid: 4242, start: 'old-start' },
  };
  vi.mocked(daemonProcessAlive).mockImplementation(
    (_pid, start) => start === 'child-start',
  );
  writeWorkspaceRecord(file, { ...stale, startedAt: Date.now() });
  expect(await runCodexHook(boot)).toBe('unavailable');
  expect(spawnDetachedDaemon).not.toHaveBeenCalled();
  writeWorkspaceRecord(file, { ...stale, startedAt: Date.now() - 31_000 });
  expect(await runCodexHook(boot)).toBe('starting');
  expect(spawnDetachedDaemon).toHaveBeenCalledOnce();
});

it('reports a stalled live launch without waiting or spawning', async () => {
  writeWorkspaceRecord(workspaceRecordPath(root, 'daemon-boot.json'), {
    id: 'stalled',
    socket,
    db,
    startedAt: Date.now() - 60_000,
    owner: { pid: 4242, start: 'child-start' },
  });
  expect(acquireStartupLock(socket)).toBe(true);
  try {
    await expect(boot()).resolves.toBe('unavailable');
    expect(daemonAvailable).toHaveBeenCalledTimes(1);
    expect(spawnDetachedDaemon).not.toHaveBeenCalled();
  } finally {
    releaseStartupLock(socket);
  }
});

it.each([9_000, 60_000])(
  'retries a %i ms old live attempt when the socket lock is free',
  async (age) => {
    writeWorkspaceRecord(workspaceRecordPath(root, 'daemon-boot.json'), {
      id: 'stalled',
      socket,
      db,
      startedAt: Date.now() - age,
      owner: { pid: 4242, start: 'child-start' },
    });
    await expect(runCodexHook(boot)).resolves.toBe('starting');
    expect(spawnDetachedDaemon).toHaveBeenCalledOnce();
  },
);

it('retries an ownerless launch after the readiness window and backoff expire', async () => {
  const file = workspaceRecordPath(root, 'daemon-boot.json');
  const attempt = { id: 'abandoned', socket, db };
  writeWorkspaceRecord(file, { ...attempt, startedAt: Date.now() - 20_000 });
  await expect(runCodexHook(boot)).resolves.toBe('unavailable');
  expect(spawnDetachedDaemon).not.toHaveBeenCalled();

  writeWorkspaceRecord(file, { ...attempt, startedAt: Date.now() - 60_000 });
  await expect(runCodexHook(boot)).resolves.toBe('starting');
  expect(spawnDetachedDaemon).toHaveBeenCalledOnce();
});

it.each(['disabled', 'session ended'] as const)(
  'revalidates the triggering session at publication (%s)',
  async (change) => {
    // The recovery child uses a real journal and database before constructing IPC.
    // Change authorization during the asynchronous listen window.
    rmSync(db);
    const start = { ...request, startedAt: 10 };
    const onReady = vi.fn();
    vi.mocked(createDaemonServer).mockImplementation(({ beforePublish }) => ({
      async listen() {
        if (change === 'disabled')
          writeLocalState(root, { enabled: false, socket, db });
        else writeCodexSessionEndMarker(root, request.hostSessionId, 11);
        beforePublish?.();
      },
      close: vi.fn().mockResolvedValue(undefined),
    }));
    await expect(
      runLoop(root, root, 100, socket, 0, db, start, true, onReady),
    ).rejects.toThrow('Workspace daemon startup is no longer authorized.');
    expect(onReady).not.toHaveBeenCalled();
  },
);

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
