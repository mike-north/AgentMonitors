/**
 * `session start` must not erase what another command wrote to
 * `.claude/agentmonitors.local.md` while its daemon was booting.
 *
 * @see ../../../../docs/specs/005-cli-reference.md §9.2, §10.4
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../hook-payload.js', () => ({ readHookPayload: vi.fn() }));
vi.mock('../daemon-ipc.js', () => ({
  probeDaemon: vi.fn().mockResolvedValue({ state: 'absent' }),
  resolveSocketPath: vi.fn((value: string) => value),
}));
vi.mock('../daemon-start.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../daemon-start.js')>()),
  startOrJoinDaemon: vi.fn(),
}));
vi.mock('../runtime-client.js', () => ({
  openSessionClient: vi.fn().mockRejectedValue(new Error('not under test')),
}));

import { startOrJoinDaemon } from '../daemon-start.js';
import { readHookPayload } from '../hook-payload.js';
import { readLocalState, writeLocalState } from '../local-state.js';
import { openSessionClient } from '../runtime-client.js';
import { runSessionStartAction } from './session.js';

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), 'am-start-state-'));
  mkdirSync(path.join(workspace, '.claude'));
  writeFileSync(
    path.join(workspace, '.claude', 'agentmonitors.local.md'),
    '---\nenabled: true\n---\n',
  );
  vi.mocked(readHookPayload).mockResolvedValue({
    session_id: 'h1',
    cwd: workspace,
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workspace, { recursive: true, force: true });
});

/** Another command records an endpoint while this start waits for its daemon. */
function recordDuringBoot(status: 'ready' | 'failed'): void {
  vi.mocked(startOrJoinDaemon).mockImplementationOnce(() => {
    writeLocalState(workspace, {
      enabled: true,
      socket: '/other.sock',
      db: '/other.db',
      reapAfterMs: 0,
    });
    return Promise.resolve(
      (status === 'ready'
        ? { status }
        : { status, message: 'no daemon' }) as Awaited<
        ReturnType<typeof startOrJoinDaemon>
      >,
    );
  });
}

describe('session start writing local state after a slow boot', () => {
  it('keeps a recorded endpoint when its own boot fails', async () => {
    recordDuringBoot('failed');
    await runSessionStartAction('claude');
    expect(readLocalState(workspace)).toMatchObject({
      socket: '/other.sock',
      db: '/other.db',
      reapAfterMs: 0,
      lastBootFailureAt: expect.any(String) as string,
    });
  });

  it('keeps other fields when its boot succeeds', async () => {
    recordDuringBoot('ready');
    await runSessionStartAction('claude');
    expect(readLocalState(workspace).reapAfterMs).toBe(0);
  });

  it.each(['ready', 'failed'] as const)(
    'leaves monitoring off when it was turned off during a %s boot',
    async (status) => {
      vi.mocked(startOrJoinDaemon).mockImplementationOnce(() => {
        writeLocalState(workspace, { enabled: false, reapAfterMs: 0 });
        return Promise.resolve({ status, message: 'no daemon' } as Awaited<
          ReturnType<typeof startOrJoinDaemon>
        >);
      });
      vi.mocked(openSessionClient).mockClear();
      await runSessionStartAction('claude');
      expect(readLocalState(workspace)).toEqual({
        enabled: false,
        reapAfterMs: 0,
      });
      expect(openSessionClient).not.toHaveBeenCalled();
    },
  );
});
