/**
 * With a reachable daemon, a delivery hook does no recovery work (issue #536,
 * 002 §10.8): one ping, then delivery. No start-attempt record is read, no
 * lock or process identity is checked and nothing is spawned.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const daemon = vi.hoisted(() => ({
  requests: [] as string[],
  socket: '/a/daemon.sock',
  probe: { state: 'compatible' } as
    | { state: 'compatible' }
    | { state: 'absent' },
}));

vi.mock('./hook-payload.js', () => ({
  readHookPayload: vi.fn().mockResolvedValue({
    session_id: 'host',
    cwd: '/a',
    hook_event_name: 'UserPromptSubmit',
  }),
}));
vi.mock('./local-state.js', () => ({
  readLocalState: vi.fn(() => ({ enabled: true, socket: daemon.socket })),
}));
vi.mock('./transport-heartbeat.js', () => ({
  writeTransportHeartbeat: vi.fn(),
}));
vi.mock('./host-evidence-record.js', () => ({
  recordHostTranscriptPath: vi.fn(),
}));
vi.mock('./daemon-ipc.js', () => ({
  probeDaemon: vi.fn(() => {
    daemon.requests.push('ping');
    return Promise.resolve(daemon.probe);
  }),
  resolveSocketPath: (socket: string) => socket,
  callDaemon: (method: string) => {
    daemon.requests.push(method);
    switch (method) {
      case 'session.list':
        return Promise.resolve([
          {
            id: 's',
            role: 'lead',
            adapter: 'claude-code',
            hostSessionId: 'host',
            workspacePath: '/a',
            status: 'active',
          },
        ]);
      case 'hook.preview':
        return Promise.resolve([]);
      case 'hook.previewReminder':
        return Promise.resolve({ reminder: null });
      default:
        return Promise.resolve(null);
    }
  },
}));
vi.mock('./hook-recovery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hook-recovery.js')>()),
  restoreHookDelivery: vi.fn().mockResolvedValue({
    restored: false,
    reason: 'pending',
    notice: 'starting',
  }),
}));
vi.mock('./daemon-start.js', () => ({
  DAEMON_START_WAIT_MS: 8_000,
  describeIncompatibleDaemon: vi.fn(),
  readStartAttempts: vi.fn(),
  resolveStartTarget: vi.fn(),
  startOrJoinDaemon: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(), spawnSync: vi.fn(), execFile: vi.fn() };
});
vi.mock('@agentmonitors/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agentmonitors/core')>()),
  readProcessStartIdentity: vi.fn(),
  readProcessTable: vi.fn(),
}));

import { spawn, spawnSync, execFile } from 'node:child_process';
import {
  readProcessStartIdentity,
  readProcessTable,
} from '@agentmonitors/core';
import { hookCommand } from './commands/hook.js';
import {
  readStartAttempts,
  resolveStartTarget,
  startOrJoinDaemon,
} from './daemon-start.js';
import { restoreHookDelivery } from './hook-recovery.js';

async function deliver(): Promise<string> {
  daemon.requests.length = 0;
  let stdout = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk, callback) => {
    stdout += String(chunk);
    if (typeof callback === 'function') callback();
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await hookCommand.parseAsync(['deliver'], { from: 'user' });
    return stdout;
  } finally {
    vi.restoreAllMocks();
  }
}

const dirs: string[] = [];
afterEach(() => {
  vi.clearAllMocks();
  daemon.probe = { state: 'compatible' };
  daemon.socket = '/a/daemon.sock';
  vi.mocked(restoreHookDelivery).mockResolvedValue({
    restored: false,
    reason: 'pending',
    notice: 'starting',
  });
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function realSocketDir(): void {
  const dir = mkdtempSync(path.join(tmpdir(), 'am-outage-'));
  dirs.push(dir);
  daemon.socket = path.join(dir, 'daemon.sock');
}

function refusedOutage(): void {
  daemon.probe = { state: 'absent' };
  vi.mocked(restoreHookDelivery).mockResolvedValue({
    restored: false,
    reason: 'refused',
    notice: 'refused until a person acts',
  });
}

it('tells the agent about a persistent outage once, then again after the daemon answers', async () => {
  realSocketDir();
  refusedOutage();
  expect(await deliver()).toContain('refused until a person acts');
  // Later hooks, each a fresh process, stay silent while the outage lasts.
  expect(await deliver()).toBe('');
  expect(await deliver()).toBe('');

  daemon.probe = { state: 'compatible' };
  await deliver();

  refusedOutage();
  expect(await deliver()).toContain('refused until a person acts');
});

it('announces a changed outage state', async () => {
  realSocketDir();
  daemon.probe = { state: 'absent' };
  vi.mocked(restoreHookDelivery).mockResolvedValue({
    restored: false,
    reason: 'pending',
    notice: 'starting',
  });
  expect(await deliver()).toContain('starting');
  expect(await deliver()).toBe('');
  vi.mocked(restoreHookDelivery).mockResolvedValue({
    restored: false,
    reason: 'backoff',
    notice: 'paused',
  });
  expect(await deliver()).toContain('paused');
});

it('does no recovery work when the daemon answers', async () => {
  await deliver();
  expect(daemon.requests.filter((request) => request === 'ping')).toEqual([
    'ping',
  ]);
  expect(daemon.requests).toContain('session.list');
  expect(restoreHookDelivery).not.toHaveBeenCalled();
  expect(startOrJoinDaemon).not.toHaveBeenCalled();
  expect(resolveStartTarget).not.toHaveBeenCalled();
  expect(readStartAttempts).not.toHaveBeenCalled();
  expect(readProcessStartIdentity).not.toHaveBeenCalled();
  expect(readProcessTable).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(spawnSync).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
});

it('enters recovery only after the ping finds no daemon', async () => {
  daemon.probe = { state: 'absent' };
  const stdout = await deliver();
  expect(restoreHookDelivery).toHaveBeenCalledTimes(1);
  expect(daemon.requests).toEqual(['ping']);
  expect(stdout).toContain('AgentMon: starting');
});
