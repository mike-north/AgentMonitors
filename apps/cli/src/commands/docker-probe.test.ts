/** Docker discovery must bound an unresponsive daemon before the smoke starts. */
import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { probeDocker } from './docker-probe.js';

describe('Docker reachability', () => {
  it('treats a timed-out probe as unavailable and supplies a deadline', () => {
    const run = vi.fn(() => {
      throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    });
    expect(probeDocker(run)).toBe('timed-out');
    expect(run).toHaveBeenCalledWith('docker', ['info'], {
      stdio: 'ignore',
      timeout: 5_000,
      killSignal: 'SIGKILL',
    });
  });

  it.skipIf(process.platform === 'win32')(
    'terminates a probe that ignores SIGTERM',
    () => {
      const run: typeof execFileSync = (_file, _args, options) =>
        execFileSync(
          '/bin/sh',
          ['-c', "trap '' TERM; while :; do :; done"],
          options,
        );
      expect(probeDocker(run, 100)).toBe('timed-out');
    },
  );

  it('distinguishes a failed probe from a timeout', () => {
    const run = vi.fn(() => {
      throw new Error('unavailable');
    });
    expect(probeDocker(run)).toBe('failed');
  });
});
