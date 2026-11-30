/** Lifecycle locks serialize the same session while preserving bounded fallback. */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  acquireCodexSessionLock,
  codexSessionLockPath,
} from './codex-session-lock.js';

it('leaves an orphaned lock in place and falls back within budget', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'codex-lock-'));
  try {
    const lock = codexSessionLockPath(workspace, 'session');
    const child = spawnSync(
      process.execPath,
      [path.join(__dirname, 'fixtures/codex-abandoned-lock.cjs'), lock],
      { timeout: 3000 },
    );
    expect(child.status).toBe(0);
    expect(existsSync(lock)).toBe(true);
    const started = performance.now();
    expect(
      await acquireCodexSessionLock(workspace, 'session', 100),
    ).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1000);
    expect(existsSync(lock)).toBe(true);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('never grants a contended lock to two simultaneous acquirers', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'codex-lock-race-'));
  try {
    const results = await Promise.all([
      acquireCodexSessionLock(workspace, 'session', 80),
      acquireCodexSessionLock(workspace, 'session', 80),
    ]);
    expect(results.filter((release) => release !== undefined)).toHaveLength(1);
    for (const release of results) release?.();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('waits for a contended lock only within its acquisition budget', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'codex-lock-'));
  try {
    const first = await acquireCodexSessionLock(workspace, 'session', 100);
    expect(first).toBeTypeOf('function');
    const start = performance.now();
    expect(
      await acquireCodexSessionLock(workspace, 'session', 80),
    ).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(1000);
    first?.();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('acquires a contended lock when the holder releases within the budget', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'codex-lock-'));
  try {
    const first = await acquireCodexSessionLock(workspace, 'session', 100);
    if (!first) throw new Error('Expected the first lock');
    setTimeout(first, 40);
    const second = await acquireCodexSessionLock(workspace, 'session', 500);
    expect(second).toBeTypeOf('function');
    second?.();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('does not serialize different host identities or workspaces', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-lock-isolation-'));
  try {
    const first = await acquireCodexSessionLock(
      path.join(root, 'one'),
      'same',
      100,
    );
    const otherSession = await acquireCodexSessionLock(
      path.join(root, 'one'),
      'other',
      100,
    );
    const otherWorkspace = await acquireCodexSessionLock(
      path.join(root, 'two'),
      'same',
      100,
    );
    expect(first).toBeTypeOf('function');
    expect(otherSession).toBeTypeOf('function');
    expect(otherWorkspace).toBeTypeOf('function');
    first?.();
    otherSession?.();
    otherWorkspace?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
