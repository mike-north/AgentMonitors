/** Detached registration must respect end markers and later same-ID resumes. */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../hook-payload.js', () => ({ readHookPayload: vi.fn() }));
vi.mock('../local-state.js', () => ({
  readLocalState: vi.fn(),
  writeLocalState: vi.fn(),
}));
vi.mock('../daemon-ipc.js', () => ({
  daemonAvailable: vi.fn(),
  probeDaemon: vi.fn(async (socket: string) => {
    const { daemonAvailable } = await import('../daemon-ipc.js');
    return (await daemonAvailable(socket))
      ? { state: 'compatible' }
      : { state: 'absent' };
  }),
  resolveSocketPath: vi.fn((value: string) => value),
  waitForDaemonAvailable: vi.fn(),
}));
vi.mock('../daemon-start.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../daemon-start.js')>()),
  startOrJoinDaemon: vi.fn(
    async (
      ...args: Parameters<typeof import('../daemon-start.js').startOrJoinDaemon>
    ) =>
      (await import('../daemon-start.test-support.js')).fakeStartOrJoin(
        ...args,
      ),
  ),
}));
vi.mock('../detached-spawn.js', () => ({
  spawnDetachedDaemon: vi.fn(),
  cliEntry: vi.fn(),
}));
vi.mock('../runtime-client.js', () => ({
  claimDeliveryClient: vi.fn(),
  commitDeliveryClient: vi.fn(),
  diagnoseHookDeliveryClient: vi.fn(),
  listSessionsClient: vi.fn().mockResolvedValue([]),
  openSessionClient: vi.fn(),
  closeSessionClient: vi.fn(),
  preparePostDeliveryClient: vi.fn(),
  previewCoalescedReminderClient: vi.fn(),
  previewSettledHighDeliveryClient: vi.fn(),
  releaseDeliveryClient: vi.fn(),
  reserveDeliveryClient: vi.fn(),
}));

import { readHookPayload } from '../hook-payload.js';
import { readLocalState } from '../local-state.js';
import { daemonAvailable, waitForDaemonAvailable } from '../daemon-ipc.js';
import {
  openSessionClient,
  closeSessionClient,
  reserveDeliveryClient,
  listSessionsClient,
} from '../runtime-client.js';
import { runSessionEndAction, runSessionStartAction } from './session.js';
import { readCodexSessionEndMarker } from '../codex-session-end-marker.js';
import { runCodexHook } from '../codex-hook-deadline.js';
import * as lifecycleLock from '../codex-session-lock.js';

let workspace: string;
let active = false;
const input = (event: string) => ({
  session_id: 'same-id',
  cwd: workspace,
  hook_event_name: event,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(waitForDaemonAvailable).mockReset();
  workspace = mkdtempSync(path.join(tmpdir(), 'codex-end-order-'));
  active = false;
  process.env['AGENTMONITORS_CODEX_REGISTER_BACKGROUND'] = '1';
  process.env['AGENTMONITORS_CODEX_STARTED_AT'] = '1';
  vi.mocked(readLocalState).mockReturnValue({
    enabled: true,
    socket: '/socket',
    db: '/db',
  });
  vi.mocked(daemonAvailable).mockResolvedValue(false);
  vi.mocked(openSessionClient).mockImplementation(async () => {
    active = true;
    return { id: 'session' } as Awaited<ReturnType<typeof openSessionClient>>;
  });
  vi.mocked(closeSessionClient).mockImplementation(async () => {
    active = false;
    return { id: 'session' } as Awaited<ReturnType<typeof closeSessionClient>>;
  });
});
afterEach(() => {
  delete process.env['AGENTMONITORS_CODEX_REGISTER_BACKGROUND'];
  delete process.env['AGENTMONITORS_CODEX_STARTED_AT'];
  rmSync(workspace, { recursive: true, force: true });
});

describe('Codex session end ordering', () => {
  it('skips a stale detached start when the end marker already exists', async () => {
    vi.mocked(daemonAvailable).mockImplementationOnce(async () => {
      expect(readCodexSessionEndMarker(workspace, 'same-id')).toEqual(
        expect.any(Number),
      );
      return false;
    });
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionEnd'));
    await runSessionEndAction('codex');
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionStart'));
    vi.mocked(waitForDaemonAvailable).mockResolvedValue(true);
    await runSessionStartAction('codex');
    expect(openSessionClient).not.toHaveBeenCalled();
    expect(closeSessionClient).not.toHaveBeenCalled();
    expect(active).toBe(false);
  });

  it('skips a stale start when the end arrives during daemon readiness wait', async () => {
    let ready: ((value: boolean) => void) | undefined;
    vi.mocked(waitForDaemonAvailable).mockReturnValue(
      new Promise((resolve) => {
        ready = resolve;
      }),
    );
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionStart'));
    const start = runSessionStartAction('codex');
    await vi.waitFor(() => expect(waitForDaemonAvailable).toHaveBeenCalled());
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionEnd'));
    await runSessionEndAction('codex');
    ready?.(true);
    await start;
    expect(openSessionClient).not.toHaveBeenCalled();
    expect(closeSessionClient).not.toHaveBeenCalled();
    expect(active).toBe(false);
  });

  it('keeps a later same-ID resume active', async () => {
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionEnd'));
    await runSessionEndAction('codex');
    process.env['AGENTMONITORS_CODEX_STARTED_AT'] = String(Date.now() + 1000);
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionStart'));
    vi.mocked(waitForDaemonAvailable).mockResolvedValue(true);
    await runSessionStartAction('codex');
    expect(active).toBe(true);
    expect(closeSessionClient).not.toHaveBeenCalled();
  });

  it('keeps a later resume active when an older detached start finishes afterward', async () => {
    let ready: ((value: boolean) => void) | undefined;
    vi.mocked(waitForDaemonAvailable).mockReturnValue(
      new Promise((resolve) => {
        ready = resolve;
      }),
    );
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionStart'));
    const oldStart = runSessionStartAction('codex');
    await vi.waitFor(() => expect(waitForDaemonAvailable).toHaveBeenCalled());
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionEnd'));
    await runSessionEndAction('codex');
    delete process.env['AGENTMONITORS_CODEX_REGISTER_BACKGROUND'];
    daemonAvailableMockForResume();
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionStart'));
    vi.mocked(reserveDeliveryClient).mockResolvedValue(null);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
    try {
      await runSessionStartAction('codex');
    } finally {
      clock.mockRestore();
    }
    expect(active).toBe(true);
    ready?.(true);
    await oldStart;
    expect(active).toBe(true);
  });

  it('serializes an end behind an in-flight open for the same session', async () => {
    let finish:
      | ((value: Awaited<ReturnType<typeof openSessionClient>>) => void)
      | undefined;
    vi.mocked(openSessionClient).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    vi.mocked(daemonAvailable).mockResolvedValue(true);
    vi.mocked(listSessionsClient).mockResolvedValueOnce([
      { id: 'session', hostSessionId: 'same-id', adapter: 'codex' } as Awaited<
        ReturnType<typeof listSessionsClient>
      >[number],
    ]);
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionStart'));
    const start = runSessionStartAction('codex');
    await vi.waitFor(() => expect(openSessionClient).toHaveBeenCalled());
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionEnd'));
    const end = runSessionEndAction('codex');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(readCodexSessionEndMarker(workspace, 'same-id')).toBeUndefined();
    active = true;
    finish?.({ id: 'session' } as Awaited<
      ReturnType<typeof openSessionClient>
    >);
    await start;
    await end;
    expect(closeSessionClient).toHaveBeenCalledWith(
      'session',
      '/socket',
      expect.any(Date),
    );
    expect(active).toBe(false);
  });

  it('falls back to the marker check and open if the lock cannot be acquired', async () => {
    const spy = vi
      .spyOn(lifecycleLock, 'acquireCodexSessionLock')
      .mockResolvedValueOnce(undefined);
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionStart'));
    vi.mocked(waitForDaemonAvailable).mockResolvedValue(true);
    try {
      await expect(runSessionStartAction('codex')).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(active).toBe(true);
  });

  it('falls back without throwing when lock acquisition fails', async () => {
    const spy = vi
      .spyOn(lifecycleLock, 'acquireCodexSessionLock')
      .mockRejectedValueOnce(new Error('lock failure'));
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionStart'));
    vi.mocked(waitForDaemonAvailable).mockResolvedValue(true);
    try {
      await expect(runSessionStartAction('codex')).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(active).toBe(true);
  });

  // Issue #879: a hook killed while holding the lock leaves it behind. Waiting
  // for it twice used up the deadline before the session was registered.
  it('registers within the hook deadline despite an orphaned lock', async () => {
    delete process.env['AGENTMONITORS_CODEX_REGISTER_BACKGROUND'];
    const orphan = lifecycleLock.codexSessionLockPath(workspace, 'same-id');
    mkdirSync(orphan, { recursive: true });
    vi.mocked(daemonAvailable).mockResolvedValue(true);
    vi.mocked(reserveDeliveryClient).mockResolvedValue(null);
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionStart'));

    await runCodexHook(() => runSessionStartAction('codex'));

    expect(active).toBe(true);
    // The recap is reserved only after registration completed in time.
    expect(reserveDeliveryClient).toHaveBeenCalled();
    // A hook that does not own the lock never removes it.
    expect(existsSync(orphan)).toBe(true);
  });

  it('still records an end and closes the row when locking fails', async () => {
    const spy = vi
      .spyOn(lifecycleLock, 'acquireCodexSessionLock')
      .mockResolvedValueOnce(undefined);
    vi.mocked(readHookPayload).mockResolvedValue(input('SessionEnd'));
    vi.mocked(daemonAvailable).mockResolvedValue(true);
    vi.mocked(listSessionsClient).mockResolvedValueOnce([
      { id: 'session', hostSessionId: 'same-id', adapter: 'codex' } as Awaited<
        ReturnType<typeof listSessionsClient>
      >[number],
    ]);
    try {
      await expect(runSessionEndAction('codex')).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(readCodexSessionEndMarker(workspace, 'same-id')).toEqual(
      expect.any(Number),
    );
    expect(closeSessionClient).toHaveBeenCalledWith(
      'session',
      '/socket',
      expect.any(Date),
    );
  });
});

/** A resumed foreground session can register against the ready daemon. */
function daemonAvailableMockForResume(): void {
  vi.mocked(daemonAvailable).mockResolvedValue(true);
}
