/** Hook diagnostics use workspace evidence without delaying delivery output. */
import { expect, it, vi } from 'vitest';
import type { DeliveryClaim, DeliveryEventSummary } from '@agentmonitors/core';

const daemon = vi.hoisted(() => ({
  requests: [] as string[],
  diagnosisWorkspaces: [] as (string | undefined)[],
  reply: (_method: string, _params: { workspacePath?: string }): unknown =>
    undefined,
}));

vi.mock('./hook-payload.js', () => ({
  readHookPayload: vi.fn().mockResolvedValue({
    session_id: 'host',
    cwd: '/a/',
    hook_event_name: 'UserPromptSubmit',
  }),
}));
vi.mock('./local-state.js', () => ({
  readLocalState: vi
    .fn()
    .mockReturnValue({ enabled: true, socket: '/a/daemon.sock' }),
}));
vi.mock('./transport-heartbeat.js', () => ({
  writeTransportHeartbeat: vi.fn(),
}));
vi.mock('./daemon-ipc.js', () => ({
  daemonAvailable: async () => {
    daemon.requests.push('ping');
    return true;
  },
  resolveSocketPath: (socket: string) => socket,
  callDaemon: async (method: string, params: { workspacePath?: string }) => {
    daemon.requests.push(method);
    if (method === 'hook.diagnose') {
      daemon.diagnosisWorkspaces.push(params.workspacePath);
    }
    return daemon.reply(method, params);
  },
}));

import { hookCommand } from './commands/hook.js';

const event = (eventId: string, workspacePath: string | null) => ({
  eventId,
  workspacePath,
  monitorId: 'monitor',
  title: 'Change',
  summary: 'Observed change',
  urgency: 'high' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
  body: 'x'.repeat(2500),
});

/** Preview and reserve expose the same events the renderer uses. */
function serve(
  reserved: DeliveryEventSummary[],
  deferred: DeliveryEventSummary[],
  foreignHold = false,
): void {
  const counts = { high: 0, normal: 0, low: 0, total: 0 };
  const claim: DeliveryClaim = {
    sessionId: 's',
    mode: 'delivery',
    lifecycle: 'turn-interruptible',
    urgency: 'high',
    message: '',
    unreadCounts: counts,
    events: reserved,
  };
  let previewed = false;
  daemon.reply = (method, params) => {
    switch (method) {
      case 'session.list':
        return [
          {
            id: 's',
            role: 'lead',
            adapter: 'codex',
            hostSessionId: 'host',
            status: 'active',
          },
        ];
      case 'hook.preview': {
        const result = previewed ? deferred : [...reserved, ...deferred];
        previewed = true;
        return result;
      }
      case 'hook.previewReminder':
        return { reminder: null };
      case 'hook.reserve':
        return reserved.length ? { reservationId: 'lease', claim } : null;
      case 'hook.commit':
        return claim;
      case 'hook.diagnose':
        return {
          sessionId: 's',
          lifecycle: 'turn-interruptible',
          workspacePath: params.workspacePath,
          unreadCounts:
            !params.workspacePath && foreignHold
              ? { ...counts, high: 1, normal: 1, total: 2 }
              : counts,
          holds:
            !params.workspacePath && foreignHold
              ? [
                  {
                    urgency: 'normal',
                    reason: 'settle-window',
                    message: 'Unsettled work',
                  },
                ]
              : [],
        };
      case 'events.list':
        return [];
      default:
        throw new Error(`Unexpected method ${method}`);
    }
  };
}

async function deliver(debug: boolean) {
  daemon.requests.length = 0;
  daemon.diagnosisWorkspaces.length = 0;
  let stdout = '';
  let stderr = '';
  let beforeOutput: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk, callback) => {
    beforeOutput = [...daemon.requests];
    stdout += String(chunk);
    if (typeof callback === 'function') callback();
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  try {
    await hookCommand.parseAsync(
      ['deliver', '--host', 'codex', ...(debug ? ['--debug'] : [])],
      { from: 'user' },
    );
    return { stdout, stderr, beforeOutput, requests: [...daemon.requests] };
  } finally {
    vi.restoreAllMocks();
  }
}

it('uses the same daemon requests before writing identical Codex stdout with debug enabled', async () => {
  const reserved = [event('first', '/a')];
  const deferred = [event('global', null), event('foreign', '/b')];
  serve(reserved, deferred);
  const plain = await deliver(false);
  serve(reserved, deferred);
  const debug = await deliver(true);

  expect(plain.stdout).toContain('Observed change');
  expect(debug.stdout).toBe(plain.stdout);
  expect(debug.beforeOutput).toEqual(plain.beforeOutput);
  expect(debug.requests).toEqual([...plain.requests, 'hook.diagnose']);
  expect(daemon.diagnosisWorkspaces).toEqual(['/a']);
  expect(debug.stderr).toContain(
    '1 of 2 settled high-urgency event(s) deferred',
  );
});

it('omits the settle hold caused entirely by another workspace', async () => {
  serve([], [], true);
  const result = await deliver(true);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('high=0 normal=0 low=0 (total 0)');
  expect(result.stderr).not.toContain('settle-window');
});

it.each([
  { label: 'one foreign event', deferred: [] },
  { label: 'foreign cap deferral', deferred: [event('second', '/b')] },
])('omits claim counts and cap holds for $label', async ({ deferred }) => {
  serve([event('first', '/b')], deferred);
  const result = await deliver(true);
  expect(result.stdout).toContain('Observed change');
  expect(result.stderr).toContain('high=0 normal=0 low=0 (total 0)');
  expect(result.stderr).not.toMatch(/events=|deferred-by-cap/);
});
