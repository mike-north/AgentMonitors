/**
 * Serialize Codex lifecycle mutations for one workspace and host identity.
 * An orphaned lock is never removed automatically: acquisition times out and
 * the caller uses best-effort ordering, preserving exclusive ownership.
 */
import { lstatSync, mkdirSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { codexAdapter } from '@agentmonitors/core';
import {
  deadlineWait,
  hookDeadlineSignal,
  hookWorkRemainingMs,
} from './codex-hook-deadline.js';

/** The longest a lifecycle mutation waits for a concurrent one. */
export const CODEX_SESSION_LOCK_WAIT_MS = 1_500;

/** Hook time a lock wait must leave for the daemon calls that follow it. */
export const CODEX_SESSION_LOCK_DEADLINE_RESERVE_MS = 500;

/**
 * The default wait: within a hook deadline, give up early enough that an
 * orphaned lock still leaves time to register or deregister best-effort.
 */
function defaultWaitMs(): number {
  const remaining = hookWorkRemainingMs();
  if (remaining === undefined) return CODEX_SESSION_LOCK_WAIT_MS;
  return Math.max(
    0,
    Math.min(
      CODEX_SESSION_LOCK_WAIT_MS,
      remaining - CODEX_SESSION_LOCK_DEADLINE_RESERVE_MS,
    ),
  );
}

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
  timeoutMs = defaultWaitMs(),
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
