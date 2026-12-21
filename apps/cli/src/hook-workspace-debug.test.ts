/** Hook diagnostics use workspace evidence without delaying delivery output. */
import { expect, it, vi } from 'vitest';
import type { DeliveryClaim, DeliveryEventSummary } from '@agentmonitors/core';

const daemon = vi.hoisted(() => ({
  requests: [] as string[],
  /** Commit handoffs and cap-diagnostic formatting, in the order they happen. */
  order: [] as string[],
  diagnosisWorkspaces: [] as (string | undefined)[],
  commitStarted: undefined as (() => void) | undefined,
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
  probeDaemon: async () => {
    daemon.requests.push('ping');
    return { state: 'compatible' };
  },
  resolveSocketPath: (socket: string) => socket,
  callDaemon: async (method: string, params: { workspacePath?: string }) => {
    daemon.requests.push(method);
    if (method === 'hook.commit') daemon.order.push(method);
    if (method === 'hook.diagnose') {
      daemon.diagnosisWorkspaces.push(params.workspacePath);
    }
    return daemon.reply(method, params);
  },
}));

vi.mock('./hook-deliver-debug.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./hook-deliver-debug.js')>();
  return {
    ...actual,
    describeCapDeferral: (
      ...args: Parameters<typeof actual.describeCapDeferral>
    ) => {
      daemon.order.push('cap-diagnostic');
      return actual.describeCapDeferral(...args);
    },
  };
});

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
  settlesAfterPreview = false,
  dropCommit = false,
  stallCommit = false,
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
        const result = previewed
          ? deferred
          : [...reserved, ...(settlesAfterPreview ? [] : deferred)];
        previewed = true;
        return result;
      }
      case 'hook.previewReminder':
        return { reminder: null };
      case 'hook.reserve':
        return reserved.length ? { reservationId: 'lease', claim } : null;
      case 'hook.commit':
        if (stallCommit) {
          daemon.commitStarted?.();
          return new Promise(() => {
            /* The reply does not arrive before the deadline. */
          });
        }
        if (dropCommit) throw new Error('commit reply dropped');
        return claim;
      case 'hook.release':
        return null;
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

async function deliver(debug: boolean, failWrite = false) {
  daemon.requests.length = 0;
  daemon.order.length = 0;
  daemon.diagnosisWorkspaces.length = 0;
  let stdout = '';
  let stderr = '';
  let beforeOutput: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk, callback) => {
    beforeOutput = [...daemon.requests];
    if (failWrite) throw new Error('stdout failed');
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
    '1 scoped settled event(s) pending beyond the reservation; 1 scoped event(s) reserved',
  );
});

it('omits the settle hold caused entirely by another workspace', async () => {
  serve([], [], true);
  const result = await deliver(true);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('high=0 normal=0 low=0 (total 0)');
  expect(result.stderr).not.toContain('settle-window');
});

it('omits claim counts and cap holds for one foreign event', async () => {
  serve([event('first', '/b')], []);
  const result = await deliver(true);
  expect(result.stdout).toContain('Observed change');
  expect(result.stderr).toContain('high=0 normal=0 low=0 (total 0)');
  expect(result.stderr).not.toMatch(/events=|deferred-by-cap/);
});

it.each([
  {
    workspace: '/a',
    diagnostic:
      '1 scoped settled event(s) pending beyond the reservation; 1 scoped event(s) reserved',
  },
  { workspace: '/b', diagnostic: 'work was deferred' },
])(
  'reports the rechecked remainder in $workspace when it settles after sizing',
  async ({ workspace, diagnostic }) => {
    const reserved = [event('first', '/a')];
    const deferred = [event('second', workspace)];
    serve(reserved, deferred, false, true);
    const plain = await deliver(false);
    serve(reserved, deferred, false, true);
    const debug = await deliver(true);

    expect(plain.stdout).toContain('more monitor updates are pending');
    expect(debug.stdout).toBe(plain.stdout);
    expect(debug.beforeOutput).toEqual(plain.beforeOutput);
    expect(debug.stderr).toContain('deferred-by-cap');
    expect(debug.stderr).toContain(diagnostic);
    if (workspace === '/b') expect(debug.stderr).not.toMatch(/\d+ scoped/);
  },
);

it('reports the pending marker after the commit reply is dropped', async () => {
  const reserved = [event('first', '/a')];
  const deferred = [event('second', '/a')];
  serve(reserved, deferred, false, true, true);
  const plain = await deliver(false);
  serve(reserved, deferred, false, true, true);
  const debug = await deliver(true);

  expect(plain.stdout).toContain('more monitor updates are pending');
  expect(debug.stdout).toBe(plain.stdout);
  expect(debug.beforeOutput).toEqual(plain.beforeOutput);
  expect(debug.requests).toContain('hook.commit');
  expect(debug.stderr).toContain('deferred-by-cap');
});

// The Codex commit window starts when stdout completes; debug work inside it
// could push a commit past the work cutoff that the plain hook would meet.
it('formats the deferral diagnostic only after the commit is handed off', async () => {
  serve([event('first', '/a')], [event('second', '/a')], false, true);
  const result = await deliver(true);
  expect(result.stdout).toContain('more monitor updates are pending');
  expect(daemon.order).toEqual(['hook.commit', 'cap-diagnostic']);
});

it('omits the deferral diagnostic when stdout fails', async () => {
  serve([event('first', '/a')], [event('second', '/a')], false, true);
  const result = await deliver(true, true);
  expect(result.stdout).toBe('');
  expect(result.requests).not.toContain('hook.commit');
  expect(result.stderr).not.toContain('deferred-by-cap');
});

it('reports the pending marker when the commit reaches the Codex deadline', async () => {
  vi.useFakeTimers();
  try {
    let notifyCommit = () => {
      /* Replaced by the promise resolver before delivery starts. */
    };
    const commitStarted = new Promise<void>((resolve) => {
      notifyCommit = resolve;
    });
    daemon.commitStarted = notifyCommit;
    serve(
      [event('first', '/a')],
      [event('second', '/a')],
      false,
      true,
      false,
      true,
    );
    const pending = deliver(true);
    await commitStarted;
    await vi.advanceTimersByTimeAsync(2000);
    const result = await pending;
    expect(result.stdout).toContain('more monitor updates are pending');
    expect(result.stderr).toContain('deferred-by-cap');
  } finally {
    daemon.commitStarted = undefined;
    vi.useRealTimers();
  }
});
