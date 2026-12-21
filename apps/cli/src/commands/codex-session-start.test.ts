/** Codex session-start hook behavior at the command boundary. */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { DeliveryClaim, DeliveryEventSummary } from '@agentmonitors/core';

vi.mock('../hook-payload.js', () => ({
  readHookPayload: vi.fn(),
}));
vi.mock('../codex-host-mode.js', () => ({
  observeCodexHost: vi
    .fn()
    .mockResolvedValue({ kind: 'tui', flags: ['--no-daemon'] }),
  writeHostObservation: vi.fn(),
}));
vi.mock('../codex-session-lock.js', () => ({
  acquireCodexSessionLock: vi.fn().mockResolvedValue(() => undefined),
}));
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
  resolveSocketPath: vi.fn((socket: string) => socket),
  // Not exercised directly by any case here (every case mocks `daemonAvailable`
  // to resolve `true`, so `session.ts`'s boot-wait branch is never entered),
  // but stubbed so the mocked module still has the shape `session.ts` imports.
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
}));
vi.mock('../runtime-client.js', () => ({
  claimDeliveryClient: vi.fn(),
  closeSessionClient: vi.fn(),
  commitDeliveryClient: vi.fn(),
  diagnoseHookDeliveryClient: vi.fn(),
  listSessionsClient: vi.fn(),
  openSessionClient: vi.fn(),
  previewCoalescedReminderClient: vi.fn().mockResolvedValue(undefined),
  previewSettledHighDeliveryClient: vi.fn().mockResolvedValue([]),
  releaseDeliveryClient: vi.fn(),
  reserveDeliveryClient: vi.fn(),
}));

import { runSessionStartAction } from './session.js';
import { observeCodexHost, writeHostObservation } from '../codex-host-mode.js';
import { hookCommand } from './hook.js';
import { spawnDetachedDaemon } from '../detached-spawn.js';
import { readHookPayload } from '../hook-payload.js';
import { readLocalState } from '../local-state.js';
import { daemonAvailable } from '../daemon-ipc.js';
import { waitForDaemonAvailable } from '../daemon-ipc.js';
import {
  commitDeliveryClient,
  openSessionClient,
  reserveDeliveryClient,
} from '../runtime-client.js';

const readHookPayloadMock = vi.mocked(readHookPayload);
const readLocalStateMock = vi.mocked(readLocalState);
const daemonAvailableMock = vi.mocked(daemonAvailable);
const openSessionClientMock = vi.mocked(openSessionClient);
const reserveMock = vi.mocked(reserveDeliveryClient);
const commitMock = vi.mocked(commitDeliveryClient);

const WORKSPACE = '/workspace/project';
const SOCKET = '/tmp/agentmonitors.sock';

function makeEvent(
  overrides: Partial<DeliveryEventSummary> = {},
): DeliveryEventSummary {
  return {
    eventId: 'e1',
    monitorId: 'm1',
    title: 't1',
    summary: 's1',
    urgency: 'high',
    createdAt: '2026-01-01T00:00:00.000Z',
    body: 'recap body text',
    ...overrides,
  };
}

function recapClaim(events: DeliveryEventSummary[]): DeliveryClaim {
  return {
    sessionId: 'session-1',
    mode: 'delivery',
    urgency: 'high',
    lifecycle: 'post-compact',
    message: `${String(events.length)} monitor(s) fired`,
    unreadCounts: {
      low: 0,
      normal: 0,
      high: events.length,
      total: events.length,
    },
    events,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  readHookPayloadMock.mockResolvedValue({
    session_id: 'host-1',
    cwd: WORKSPACE,
  });
  readLocalStateMock.mockReturnValue({
    enabled: true,
    socket: SOCKET,
    db: '/tmp/agentmonitors.db',
  });
  daemonAvailableMock.mockResolvedValue(true);
  openSessionClientMock.mockResolvedValue({
    id: 'session-1',
    adapter: 'claude-code',
    hostSessionId: 'host-1',
    agentIdentity: 'agent-1',
    role: 'lead',
    hookStatePath: '/tmp/hook-state.json',
    status: 'active',
    baselineAt: new Date('2026-01-01T00:00:00.000Z'),
    lastActiveAt: new Date('2026-01-01T00:00:00.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  });
});

describe("session start's actual Commander action (issue #442, round-18 review)", () => {
  it('records sanitized host evidence for an enabled foreground Codex start', async () => {
    readHookPayloadMock.mockResolvedValue({
      session_id: 'host-1',
      cwd: WORKSPACE,
      hook_event_name: 'SessionStart',
    });
    await runSessionStartAction('codex');
    expect(observeCodexHost).toHaveBeenCalledOnce();
    expect(writeHostObservation).toHaveBeenCalledWith(
      WORKSPACE,
      'host-1',
      expect.any(Number),
      { kind: 'tui', flags: ['--no-daemon'] },
    );
  });
  it('registers in the background without reserving an invisible recap', async () => {
    const previous = process.env['AGENTMONITORS_CODEX_REGISTER_BACKGROUND'];
    process.env['AGENTMONITORS_CODEX_REGISTER_BACKGROUND'] = '1';
    readHookPayloadMock.mockResolvedValue({
      session_id: 'host-1',
      cwd: WORKSPACE,
      hook_event_name: 'SessionStart',
    });
    daemonAvailableMock.mockResolvedValue(false);
    vi.mocked(waitForDaemonAvailable).mockResolvedValue(true);
    try {
      await runSessionStartAction('codex');
      expect(openSessionClientMock).toHaveBeenCalled();
      expect(reserveMock).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined)
        delete process.env['AGENTMONITORS_CODEX_REGISTER_BACKGROUND'];
      else process.env['AGENTMONITORS_CODEX_REGISTER_BACKGROUND'] = previous;
    }
  });
  it('returns zero without output when daemon spawn throws', async () => {
    readHookPayloadMock.mockResolvedValue({
      session_id: 'host-1',
      cwd: WORKSPACE,
      hook_event_name: 'SessionStart',
    });
    daemonAvailableMock.mockResolvedValue(false);
    vi.mocked(spawnDetachedDaemon).mockImplementationOnce(() => {
      throw new Error('spawn failed');
    });
    const spy = vi.spyOn(process.stdout, 'write');
    const previous = process.exitCode;
    try {
      await hookCommand.parseAsync([
        'node',
        'test',
        'session-start',
        '--host',
        'codex',
      ]);
      expect(process.exitCode).toBe(0);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      process.exitCode = previous;
    }
  });
  it('does not open or reserve for a Codex non-start event', async () => {
    readHookPayloadMock.mockResolvedValue({
      session_id: 'host-1',
      cwd: WORKSPACE,
      hook_event_name: 'Stop',
    });
    await runSessionStartAction('codex');
    expect(openSessionClientMock).not.toHaveBeenCalled();
    expect(reserveMock).not.toHaveBeenCalled();
  });

  it('uses the measured envelope for a Codex start recap', async () => {
    readHookPayloadMock.mockResolvedValue({
      session_id: 'host-1',
      cwd: WORKSPACE,
      hook_event_name: 'SessionStart',
    });
    const claim = recapClaim([makeEvent()]);
    reserveMock.mockResolvedValueOnce({ reservationId: 'codex', claim });
    commitMock.mockResolvedValueOnce(claim);
    let written = '';
    const spy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(
        (
          chunk: string | Uint8Array,
          callback?: (error?: Error | null) => void,
        ) => {
          written += String(chunk);
          callback?.();
          return true;
        },
      );
    try {
      await runSessionStartAction('codex');
    } finally {
      spy.mockRestore();
    }
    const output = JSON.parse(written) as Record<string, unknown>;
    expect(Object.keys(output)).toEqual(['hookSpecificOutput']);
    expect(output.hookSpecificOutput).toEqual({
      hookEventName: 'SessionStart',
      additionalContext: expect.any(String),
    });
  });
});
