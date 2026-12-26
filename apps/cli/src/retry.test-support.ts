import type { RuntimeStore } from '@agentmonitors/core';

/** Fail one attempt at a retained observation, as a storage fault does. @internal */
export function failRetry(
  store: RuntimeStore,
  id: string,
  message: string,
  now = new Date(),
) {
  const cause = new Error(message);
  try {
    store.attemptMaterializationRetry(
      id,
      () => {
        throw cause;
      },
      { now },
    );
  } catch (error) {
    if (error !== cause) throw error;
  }
  return store.getMaterializationRetry(id);
}

/** One retained observation as stored, with its monitor's retry position. @internal */
export interface StoredRetry {
  id: string;
  data: string;
  attempts: number;
  attempted_at: number | null;
  last_error: string | null;
  next_attempt_at: number | null;
  failed: number;
}

/** Read retained observations without the store. @internal */
export function storedRetries(db: {
  prepare(sql: string): { all(): unknown[] };
}): StoredRetry[] {
  return db
    .prepare(
      `SELECT l.id, l.data, k.attempts, k.attempted_at, k.last_error,
              k.next_attempt_at, k.failed
         FROM events_log l LEFT JOIN events_keys k
           ON k.reaction = 'materialize' AND k.key = l.key
        WHERE l.topic = 'monitor-event' AND l.settled_at IS NULL
        ORDER BY l.sequence`,
    )
    .all() as StoredRetry[];
}
