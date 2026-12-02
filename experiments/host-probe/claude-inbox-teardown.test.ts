/** Cleanup attribution recognizes only the exact termination signals sent to a healthy leader. */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isCleanupExit } from './claude-inbox.mjs';

describe('cleanup exit attribution', () => {
  it('accepts only a sent signal or its conventional exit code during eligible cleanup', () => {
    const term = { cleanupEligible: true, cleanupSignals: new Set(['SIGTERM']) };
    const kill = { cleanupEligible: true, cleanupSignals: new Set(['SIGKILL']) };
    expect(isCleanupExit(term, 143, null)).toBe(true);
    expect(isCleanupExit(term, null, 'SIGTERM')).toBe(true);
    expect(isCleanupExit(kill, 137, null)).toBe(true);
    expect(isCleanupExit(kill, null, 'SIGKILL')).toBe(true);
    expect(isCleanupExit(term, 1, null)).toBe(false);
    expect(isCleanupExit(term, 137, null)).toBe(false);
    expect(isCleanupExit(kill, 143, null)).toBe(false);
    expect(isCleanupExit(term, null, 'SIGUSR2')).toBe(false);
    expect(isCleanupExit({ ...term, cleanupEligible: false }, 143, null)).toBe(false);
    expect(isCleanupExit(term, 143, 'SIGTERM')).toBe(false);
  });
  for (const scenario of ['peer-subagent', 'peer-gone']) {
    it(`records ${scenario} when a fake host handles SIGTERM by exiting 143`, () => {
      const root = mkdtempSync(join(import.meta.dirname, '.teardown-'));
      try {
        const executable = join(root, 'claude'), output = join(root, 'out');
        copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
        chmodSync(executable, 0o700);
        const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, scenario, output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: join(root, 'sent'), FAKE_TERM_143: '1', ...(scenario === 'peer-subagent' ? { FAKE_ALIAS: '1' } : {}) }, encoding: 'utf8', timeout: 10000 });
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        expect(existsSync(output)).toBe(true);
        expect(JSON.parse(readFileSync(output, 'utf8')).scenario).toBe(scenario);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 12000);
  }
});
