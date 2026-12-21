/**
 * Test support: put a session into the state a real host loss leaves behind
 * once its suspension has run out (002 §6.3), so a test can drive the tick
 * path that retires an owner without waiting out the retention period.
 *
 * @internal
 */
import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { RuntimeDb } from '../storage/db.js';
import { agentSessions } from '../storage/schema.js';
import type { RuntimeStore } from './store.js';

/** Mark `sessionId` suspended with an expiry that has already passed. */
export function expireSuspension(
  store: RuntimeStore,
  sessionId: string,
  now: Date = new Date(),
): void {
  suspendUntil(
    store,
    sessionId,
    new Date(now.getTime() - 3_600_000),
    new Date(now.getTime() - 1_000),
  );
}

/** Mark `sessionId` suspended from `suspendedAt` until `expiresAt`. */
export function suspendUntil(
  store: RuntimeStore,
  sessionId: string,
  suspendedAt: Date,
  expiresAt: Date,
): void {
  const db = (store as unknown as { db: RuntimeDb }).db;
  (db as unknown as BetterSQLite3Database)
    .update(agentSessions)
    .set({
      status: 'suspended',
      suspendedAt,
      suspensionExpiresAt: expiresAt,
    })
    .where(eq(agentSessions.id, sessionId))
    .run();
}
