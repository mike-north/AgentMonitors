import { describe, expect, it } from 'vitest';
import type { AgentSessionRecord } from '@agentmonitors/core';
import { daemonMethods, decodeDaemonReply } from './daemon-methods.js';
import { describeHostProcess } from './commands/session.js';

const base = {
  adapter: 'claude-code',
  hostSessionId: 'host',
  agentIdentity: 'agent',
  hookStatePath: 'hook.json',
};

describe('host-process evidence on the daemon wire (002 §6.3)', () => {
  const params = daemonMethods['session.open'].params;

  it('accepts identified, unknown and absent evidence in session.open params', () => {
    expect(
      params.parse({
        ...base,
        hostProcess: { kind: 'identified', pid: 42, startTime: '99' },
      }).hostProcess,
    ).toEqual({ kind: 'identified', pid: 42, startTime: '99' });
    expect(
      params.parse({
        ...base,
        hostProcess: { kind: 'unknown', reason: 'not verified' },
      }).hostProcess,
    ).toEqual({ kind: 'unknown', reason: 'not verified' });
    expect(params.parse(base).hostProcess).toBeUndefined();
  });

  it('rejects malformed evidence', () => {
    for (const hostProcess of [
      { kind: 'identified', pid: 0, startTime: '99' },
      { kind: 'identified', pid: 1.5, startTime: '99' },
      { kind: 'identified', pid: 42, startTime: '' },
      { kind: 'identified', pid: 42 },
      { kind: 'unknown' },
      { kind: 'other', reason: 'x' },
    ]) {
      expect(() => params.parse({ ...base, hostProcess })).toThrow();
    }
  });

  it('decodes a session reply with and without evidence', () => {
    const wire = {
      id: 's',
      adapter: 'claude-code',
      hostSessionId: 'host',
      agentIdentity: 'agent',
      role: 'lead',
      hookStatePath: 'hook.json',
      status: 'active',
      baselineAt: '2026-01-01T00:00:00.000Z',
      lastActiveAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(decodeDaemonReply('session.list', [wire])[0]?.hostProcess).toBe(
      undefined,
    );
    const decoded = decodeDaemonReply('session.list', [
      {
        ...wire,
        hostProcess: {
          kind: 'identified',
          pid: 42,
          startTime: '99',
          observedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    ]);
    expect(decoded[0]?.hostProcess).toMatchObject({
      kind: 'identified',
      pid: 42,
    });
    expect(() =>
      decodeDaemonReply('session.list', [
        { ...wire, hostProcess: { kind: 'identified', pid: 'x' } },
      ]),
    ).toThrow();
  });
});

describe('session list host output', () => {
  const session = (hostProcess?: AgentSessionRecord['hostProcess']) =>
    ({ hostProcess }) as AgentSessionRecord;
  const observedAt = new Date(0);

  it('prints host pid, host unknown, or nothing', () => {
    expect(
      describeHostProcess(
        session({ kind: 'identified', pid: 42, startTime: '9', observedAt }),
      ),
    ).toBe('  host pid 42');
    expect(
      describeHostProcess(
        session({ kind: 'unknown', reason: 'x', observedAt }),
      ),
    ).toBe('  host unknown');
    expect(describeHostProcess(session())).toBe('');
  });
});
