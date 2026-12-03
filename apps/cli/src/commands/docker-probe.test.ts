/** Docker discovery must bound an unresponsive daemon before the smoke starts. */
import { describe, expect, it, vi } from 'vitest';
import { probeDocker } from './docker-probe.js';

describe('Docker reachability', () => {
  it('treats a timed-out probe as unavailable and supplies a deadline', () => {
    const run = vi.fn(() => {
      throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    });
    expect(probeDocker(run)).toBe(false);
    expect(run).toHaveBeenCalledWith('docker', ['info'], {
      stdio: 'ignore',
      timeout: 5_000,
    });
  });
});
