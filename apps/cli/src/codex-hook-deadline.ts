/**
 * Bound foreground Codex waits on daemon IPC, stdout, and reservation cleanup.
 * Local synchronous work, including state-file access and rendering, is not
 * an external wait and cannot be interrupted by this event-loop deadline.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** Match the existing daemon RPC timeout in daemon-ipc.ts. */
export const CODEX_HOOK_DEADLINE_MS = 2_000;

class HookDeadlineError extends Error {
  constructor() {
    super('Codex hook deadline exceeded');
  }
}

interface DeadlineContext {
  work: AbortSignal;
  cleanup: AbortSignal;
  releasing: boolean;
  reservations: Set<() => Promise<void>>;
  releases: Set<Promise<void>>;
  now: () => number;
  workCutoff: number;
  cleanupCutoff: number;
  expireWork: () => void;
  expireCleanup: () => void;
}

const storage = new AsyncLocalStorage<DeadlineContext>();

/** The active signal applies the same deadline to nested daemon calls and writes. */
export function hookDeadlineSignal(): AbortSignal | undefined {
  const context = storage.getStore();
  if (context) {
    if (context.now() >= context.cleanupCutoff) context.expireCleanup();
    else if (context.now() >= context.workCutoff) context.expireWork();
  }
  return context?.releasing ? context.cleanup : context?.work;
}

/** Time left for hook work, or `undefined` outside a hook deadline. */
export function hookWorkRemainingMs(): number | undefined {
  const context = storage.getStore();
  return context ? context.workCutoff - context.now() : undefined;
}

/** Await an operation only while the current phase of the hook remains live. */
export async function deadlineWait<T>(operation: Promise<T>): Promise<T> {
  const signal = hookDeadlineSignal();
  if (!signal) return await operation;
  if (signal.aborted) {
    // The operation may have started synchronously before the cutoff check.
    void operation.catch(() => {
      /* Its result is no longer observable. */
    });
    throw new HookDeadlineError();
  }
  return await new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      reject(new HookDeadlineError());
    };
    signal.addEventListener('abort', abort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        if (hookDeadlineSignal()?.aborted) {
          reject(new HookDeadlineError());
          return;
        }
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Attempt a known reservation release during the remaining cleanup budget. */
export function releaseWithinHookDeadline(
  release: () => Promise<void>,
): Promise<void> {
  const context = storage.getStore();
  if (!context) return release();
  const pending = storage.run({ ...context, releasing: true }, async () => {
    try {
      await deadlineWait(release());
    } catch {
      /* The lease is the backstop. */
    }
  });
  context.releases.add(pending);
  void pending.then(() => context.releases.delete(pending));
  return pending;
}

/** Register a known reservation so deadline expiry can initiate its release. */
export function trackHookReservation(release: () => Promise<void>): () => void {
  const context = storage.getStore();
  if (!context)
    return () => {
      /* No hook deadline owns this reservation. */
    };
  context.reservations.add(release);
  return () => {
    context.reservations.delete(release);
  };
}

/** Run a hook with an absolute deadline and a bounded best-effort cleanup window. */
export async function runCodexHook<T>(
  action: () => Promise<T>,
  budgetMs = CODEX_HOOK_DEADLINE_MS,
  now: () => number = () => performance.now(),
): Promise<T | undefined> {
  const work = new AbortController();
  const cleanup = new AbortController();
  const cleanupMs = Math.min(200, Math.max(1, Math.floor(budgetMs / 10)));
  const started = now();
  const state = { expired: false, cleanupExpired: false };
  const context: DeadlineContext = {
    work: work.signal,
    cleanup: cleanup.signal,
    releasing: false,
    reservations: new Set(),
    releases: new Set(),
    now,
    workCutoff: started + budgetMs - cleanupMs,
    cleanupCutoff: started + budgetMs,
    expireWork: () => {
      if (state.expired) return;
      state.expired = true;
      for (const release of context.reservations) {
        void storage.run(context, () => releaseWithinHookDeadline(release));
      }
      work.abort();
    },
    expireCleanup: () => {
      if (state.cleanupExpired) return;
      state.cleanupExpired = true;
      cleanup.abort();
      context.expireWork();
    },
  };
  const workTimer = setTimeout(
    context.expireWork,
    Math.max(0, budgetMs - cleanupMs),
  );
  const hardTimer = setTimeout(context.expireCleanup, budgetMs);
  try {
    return await storage.run(context, async () => {
      try {
        return await deadlineWait(action());
      } catch (error) {
        if (error instanceof HookDeadlineError) return undefined;
        throw error;
      }
    });
  } finally {
    clearTimeout(workTimer);
    // The process must not exit while known release requests can still finish.
    // Each release observes the same absolute cleanup cutoff.
    await Promise.all(context.releases);
    clearTimeout(hardTimer);
    cleanup.abort();
  }
}
