import { describe, expect, it } from 'vitest';
import { describeDormancyRisk } from './session.js';

const base = { workspacePath: process.cwd() };

describe('describeDormancyRisk (issue #808)', () => {
  it('says nothing when the running daemon has idle reaping off', () => {
    expect(
      describeDormancyRisk({ ...base, reapAfterMs: 0, daemonRunning: true }),
    ).toBeUndefined();
  });

  it('names a running daemon’s reap setting and how to replace it', () => {
    const note = describeDormancyRisk({
      ...base,
      reapAfterMs: 300_000,
      daemonRunning: true,
    });
    expect(note).toContain('dormant after 30 minutes without activity');
    expect(note).toContain('(--reap-after-ms 300000)');
    expect(note).toContain(
      '`agentmonitors daemon stop`, then `agentmonitors daemon run --detach --reap-after-ms 0`',
    );
    expect(note).toContain('not on a daemon started by an earlier release');
    expect(note).toContain('add your monitors directory');
  });

  it('asks for no stop when no daemon is running', () => {
    const note = describeDormancyRisk({
      ...base,
      reapAfterMs: undefined,
      daemonRunning: false,
    });
    expect(note).toContain('(the default)');
    expect(note).not.toContain('daemon stop');
    expect(note).not.toContain('earlier release');
  });

  it('gives commands that reach the same workspace and socket', () => {
    expect(
      describeDormancyRisk({
        reapAfterMs: 1,
        daemonRunning: true,
        workspacePath: '/work/a b',
        explicitSocket: '/tmp/d.sock',
      }),
    ).toContain(
      "`cd '/work/a b' && agentmonitors daemon stop --socket '/tmp/d.sock'`, then `cd '/work/a b' && agentmonitors daemon run --detach --reap-after-ms 0 --socket '/tmp/d.sock'`",
    );
  });
});
