import { afterEach, expect, it, vi } from 'vitest';
import { hookWorkspacePath } from './hook-workspace.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

const payload = { cwd: '/ws/src' };

it('prefers CLAUDE_PROJECT_DIR over the payload cwd for Claude only', () => {
  vi.stubEnv('CLAUDE_PROJECT_DIR', '/ws');
  expect(hookWorkspacePath('claude', payload)).toBe('/ws');
  expect(hookWorkspacePath('codex', payload)).toBe('/ws/src');
});

it('uses the payload cwd, then the process cwd, without CLAUDE_PROJECT_DIR', () => {
  vi.stubEnv('CLAUDE_PROJECT_DIR', undefined);
  expect(hookWorkspacePath('claude', payload)).toBe('/ws/src');
  expect(hookWorkspacePath('claude', {})).toBe(process.cwd());
});

it.each(['claude', 'codex'] as const)(
  'normalizes the %s workspace the way session open does',
  (host) => {
    vi.stubEnv('CLAUDE_PROJECT_DIR', undefined);
    expect(hookWorkspacePath(host, { cwd: '/ws/a/../' })).toBe('/ws');
  },
);
