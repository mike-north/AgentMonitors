/** A completed push must settle its lease before diagnostic I/O can delay it. */
import { expect, it, vi } from 'vitest';
import type {
  AgentMonitorRuntime,
  AgentSessionRecord,
} from '@agentmonitors/core';
const fake = vi.hoisted(() => ({ rejectRead: false, readCount: 0 }));

vi.mock('./transport-heartbeat.js', () => ({
  writeTransportHeartbeat: (input: { lastDeliveryAt?: Date }) => {
    if (input.lastDeliveryAt)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  },
}));
vi.mock('./codex-control.js', () => {
  class Rejected extends Error {}
  return {
    CodexRequestRejectedError: Rejected,
    CodexControl: class {
      initialize() {
        return Promise.resolve();
      }
      close() {
        // This in-memory control has no socket resources.
      }
      request(method: string) {
        if (method === 'thread/loaded/list')
          return Promise.resolve({ data: ['thread'] });
        if (method === 'thread/read') {
          fake.readCount++;
          if (fake.rejectRead) return Promise.reject(new Rejected());
          return Promise.resolve({
            thread: {
              id: 'thread',
              cwd: '/workspace',
              status: { type: 'active' },
              turns: [{ id: 'turn', status: 'inProgress' }],
            },
          });
        }
        return Promise.resolve({ turnId: 'turn' });
      }
    },
  };
});

import { CodexDelivery } from './codex-delivery.js';

it('reports a rejected binding when thread reads are rejected twice', async () => {
  fake.rejectRead = true;
  fake.readCount = 0;
  const session = {
    id: 'lead',
    adapter: 'codex',
    role: 'lead',
    status: 'active',
    hostSessionId: 'thread',
    workspacePath: '/workspace',
  } as AgentSessionRecord;
  const runtime = {
    listSessions: () => [session],
    setSessionTransportBinding: () => true,
  } as unknown as AgentMonitorRuntime;
  const delivery = new CodexDelivery(runtime, {
    workspacePath: '/workspace',
    controlSocketPath: '/control',
    daemonSocketPath: '/daemon',
  });
  try {
    await delivery.poll();
    expect(fake.readCount).toBe(2);
    expect(delivery.status(session).reason).toContain('binding rejected');
    expect(delivery.status(session).reason).not.toContain('socket unreachable');
  } finally {
    fake.rejectRead = false;
    await delivery.close();
  }
});

it('commits an accepted delivery before a slow heartbeat consumes its lease', async () => {
  const session = {
    id: 'lead',
    adapter: 'codex',
    role: 'lead',
    status: 'active',
    hostSessionId: 'thread',
    workspacePath: '/workspace',
  } as AgentSessionRecord;
  let deadline = 0;
  const commit = vi.fn(() => Date.now() < deadline);
  const runtime = {
    listSessions: () => [session],
    setSessionTransportBinding: () => true,
    reserveDelivery: () => {
      deadline = Date.now() + 100;
      return {
        reservationId: 'reservation',
        expiresAt: deadline,
        claim: {
          events: [],
          urgency: 'high',
          message: 'work',
          sessionId: 'lead',
        },
      };
    },
    commitDelivery: commit,
    releaseDelivery: () => undefined,
  } as unknown as AgentMonitorRuntime;
  const delivery = new CodexDelivery(runtime, {
    workspacePath: '/workspace',
    controlSocketPath: '/control',
    daemonSocketPath: '/daemon',
  });
  await delivery.poll();
  expect(commit).toHaveReturnedWith(true);
  await delivery.close();
});
