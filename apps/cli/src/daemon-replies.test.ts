import { describe, expect, it } from 'vitest';
import { doctorReply } from './daemon-replies.js';

describe('doctor reply', () => {
  it('reads an unrecognized source-health severity as a warning', () => {
    const shape = doctorReply.parse({
      generatedAt: '2026-01-01T00:00:00.000Z',
      monitorsDir: '/w/.claude/monitors',
      monitorsDirExists: true,
      monitors: [
        {
          id: 'm',
          displayName: 'm',
          sourceName: 'command-poll',
          urgency: 'normal',
          valid: true,
          neverObserved: false,
          due: false,
          cadence: 'every 30s',
          delivery: {
            unread: 0,
            claimed: 0,
            acknowledged: 0,
            netSuppressed: 0,
          },
          sourceHealth: { severity: 'info', message: 'from a newer daemon' },
        },
      ],
      invalidCount: 0,
      parseErrors: [],
      duplicateIds: [],
      leadSessions: [],
      hasLeadSession: false,
    });
    expect(shape.monitors[0]?.sourceHealth).toEqual({
      severity: 'warning',
      message: 'from a newer daemon',
    });
  });
});
