import type { Database } from 'better-sqlite3';

/** Derive a pre-ledger fixture before restoring the released table shapes (004 §2.11). @internal */
export function restoreUnversionedDatabase(client: Database): void {
  client.pragma('user_version = 0');
}
