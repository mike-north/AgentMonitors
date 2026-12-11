import type { Database } from 'better-sqlite3';

/** Derive a pre-ledger fixture before restoring the released table shapes (004 §3.4). @internal */
export function restoreUnversionedDatabase(client: Database): void {
  restoreVersionTwoDatabase(client);
  client.exec(`
    ALTER TABLE legacy_inbox_items RENAME TO inbox_items;
    DROP TABLE agentmonitors_migrations;
  `);
}

/** Undo the journal migration while retaining the inbox archive (002 §3.2). @internal */
export function restoreVersionTwoDatabase(client: Database): void {
  client.exec(`
    DROP TABLE command_lives;
    DROP TABLE command_pids;
    DROP TABLE restart_sweeps;
    DELETE FROM agentmonitors_migrations WHERE version = 3;
  `);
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
