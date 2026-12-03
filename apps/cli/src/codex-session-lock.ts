/**
 * Serialize Codex lifecycle mutations for one workspace and host identity.
 * An orphaned lock is never removed automatically: acquisition times out and
 * the caller uses best-effort ordering, preserving exclusive ownership.
 */
import { lstatSync, mkdirSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { codexAdapter } from '@agentmonitors/core';
import { deadlineWait, hookDeadlineSignal } from './codex-hook-deadline.js';

/** Detached registration may wait briefly for a concurrent lifecycle operation. */
export const CODEX_SESSION_LOCK_WAIT_MS = 1_500;

/** Locate the lock beside the isolated Codex session marker. */
export function codexSessionLockPath(
  workspacePath: string,
  hostSessionId: string,
): string {
  return path.join(
    path.dirname(
      codexAdapter.defaultHookStatePath({ workspacePath, hostSessionId }),
    ),
    'lifecycle.lock',
  );
}

/** Acquire an exclusive directory lock or return undefined for best-effort fallback. */
export async function acquireCodexSessionLock(
  workspacePath: string,
  hostSessionId: string,
  timeoutMs = CODEX_SESSION_LOCK_WAIT_MS,
): Promise<(() => void) | undefined> {
  try {
    const lock = codexSessionLockPath(workspacePath, hostSessionId);
    mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    const until = performance.now() + timeoutMs;
    for (;;) {
      if (hookDeadlineSignal()?.aborted) return undefined;
      try {
        mkdirSync(lock, { mode: 0o700 });
        const owned = lstatSync(lock);
        return () => {
          try {
            const current = lstatSync(lock);
            if (current.dev === owned.dev && current.ino === owned.ino)
              rmdirSync(lock);
          } catch {
            /* A missing or replaced lock is not ours to remove. */
          }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
          return undefined;
      }
      const remaining = until - performance.now();
      if (remaining <= 0) return undefined;
      await deadlineWait(
        new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(25, remaining)),
        ),
      );
    }
  } catch {
    return undefined;
  }
}
