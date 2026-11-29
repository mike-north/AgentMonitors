/** Deadline containment preserves unread work when a hook cannot finish. */
import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  hookDeadlineSignal,
  runCodexHook,
  trackHookReservation,
} from './codex-hook-deadline.js';
import {
  writeAndCommitHookDelivery,
  writeStreamChunk,
} from './commands/hook.js';

describe('Codex foreground deadline', () => {
  it('rejects a late write and a late commit even before the abort timer fires', async () => {
    let now = 0;
    const write = vi.fn();
    const commit = vi.fn();
    const release = vi.fn().mockResolvedValue(undefined);
    const flow = {
      output: {
        continue: true as const,
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: 'work',
        },
      },
      moreDeferred: false,
      previewCount: undefined,
      reservedClaim: {} as never,
      commit,
      release,
    };
    await runCodexHook(
      async () => {
        now = 95;
        await writeAndCommitHookDelivery(flow, write);
      },
      100,
      () => now,
    );
    expect(write).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    now = 0;
    await runCodexHook(
      async () => {
        await writeAndCommitHookDelivery(flow, () => {
          now = 95;
        });
      },
      100,
      () => now,
    );
    expect(commit).not.toHaveBeenCalled();
  });
  it('does not commit a stalled write and attempts release before returning', async () => {
    let output = '';
    const stream = new Writable({
      write(_chunk, _encoding, _callback) {
        /* The host stops consuming. */
      },
    });
    const commit = vi.fn();
    const release = vi.fn().mockResolvedValue(undefined);
    const started = Date.now();
    const result = await runCodexHook(async () => {
      const untrack = trackHookReservation(release);
      try {
        await writeAndCommitHookDelivery(
          {
            output: {
              continue: true,
              hookSpecificOutput: {
                hookEventName: 'UserPromptSubmit',
                additionalContext: 'work',
              },
            },
            moreDeferred: false,
            previewCount: undefined,
            reservedClaim: {} as never,
            commit,
            release,
          },
          async (payload) => {
            const bytes = JSON.stringify(payload);
            await writeStreamChunk(stream, bytes);
            output = bytes;
          },
        );
      } finally {
        untrack();
      }
    }, 100);
    expect(result).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(process.exitCode ?? 0).toBe(0);
    expect(output).toBe('');
    expect(commit).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it('does not commit if a timed-out write later completes', async () => {
    let finish: (() => void) | undefined;
    const stalled = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const commit = vi.fn();
    const release = vi.fn().mockResolvedValue(undefined);
    await runCodexHook(async () => {
      const untrack = trackHookReservation(release);
      try {
        await writeAndCommitHookDelivery(
          {
            output: {
              continue: true,
              hookSpecificOutput: {
                hookEventName: 'SessionStart',
                additionalContext: 'work',
              },
            },
            moreDeferred: false,
            previewCount: undefined,
            reservedClaim: {} as never,
            commit,
            release,
          },
          () => stalled,
        );
      } finally {
        untrack();
      }
    }, 100);
    finish?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(commit).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it('bounds an unresponsive release by the same absolute deadline', async () => {
    let cleanupSignal: AbortSignal | undefined;
    const release = vi.fn(() => {
      cleanupSignal = hookDeadlineSignal();
      return new Promise<void>(() => {
        /* The daemon never replies. */
      });
    });
    const started = Date.now();
    await runCodexHook(async () => {
      trackHookReservation(release);
      await new Promise<void>(() => {
        /* The foreground operation never completes. */
      });
    }, 100);
    expect(release).toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(cleanupSignal?.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
