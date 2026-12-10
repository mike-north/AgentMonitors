import type { Database } from 'better-sqlite3';

/** Derive a pre-ledger fixture before restoring the released table shapes (004 §3.4). @internal */
export function restoreUnversionedDatabase(client: Database): void {
  client.exec('DROP TABLE agentmonitors_migrations');
}

/** Read the ordered migrations recorded by the workspace (004 §3.4). @internal */
export function recordedMigrationVersions(client: Database): number[] {
  return client
    .prepare<
      [],
      number
    >('SELECT version FROM agentmonitors_migrations ORDER BY version')
    .pluck()
    .all();
}
