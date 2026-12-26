import type { Database } from 'better-sqlite3';

/** Undo the moves of waiting retries and held batches to the events package (002 §3.2). @internal */
export function restoreVersionTenDatabase(client: Database): void {
  client.exec(`
    DROP TRIGGER fence_monitor_state_held_insert_12;
    DROP TRIGGER fence_monitor_state_held_update_12;
    DROP TRIGGER fence_ephemeral_monitors_held_update_12;
    DROP TRIGGER fence_materialization_retry_outbox_insert_11;
    DROP TABLE events_log;
    DROP TABLE events_reactions;
    DROP TABLE events_queue;
    DROP TABLE events_keys;
    DROP TABLE events_migrations;
    DELETE FROM agentmonitors_migrations WHERE version >= 11;
  `);
}

/** Undo the projection index, and the write fence and empty fenced inbox against lock-unsafe releases (002 §3.2). @internal */
export function restoreVersionSevenDatabase(client: Database): void {
  restoreVersionTenDatabase(client);
  const fences = client
    .prepare<
      [],
      string
    >(`SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'fence_*'`)
    .pluck()
    .all();
  for (const fence of fences) client.exec(`DROP TRIGGER ${fence}`);
  client.exec(`
    DROP TABLE IF EXISTS inbox_items;
    DROP INDEX IF EXISTS idx_session_event_state_event;
    DELETE FROM agentmonitors_migrations WHERE version >= 8;
  `);
}

/** Undo the host-process columns while retaining receipt storage (002 §6.3). @internal */
export function restoreVersionFourDatabase(client: Database): void {
  restoreVersionSevenDatabase(client);
  client.exec(`
    ALTER TABLE agent_sessions DROP COLUMN suspension_expires_at;
    ALTER TABLE agent_sessions DROP COLUMN suspended_at;
    ALTER TABLE agent_sessions DROP COLUMN host_process_surface;
    ALTER TABLE agent_sessions DROP COLUMN host_process_kind;
    ALTER TABLE agent_sessions DROP COLUMN host_process_pid;
    ALTER TABLE agent_sessions DROP COLUMN host_process_start_time;
    ALTER TABLE agent_sessions DROP COLUMN host_process_detail;
    ALTER TABLE agent_sessions DROP COLUMN host_process_observed_at;
    DELETE FROM agentmonitors_migrations WHERE version >= 5;
  `);
}

/** Undo receipt storage while retaining the command journal (004 §2.15). @internal */
export function restoreVersionThreeDatabase(client: Database): void {
  restoreVersionFourDatabase(client);
  client.exec(`
    ALTER TABLE agent_sessions DROP COLUMN registered_at;
    ALTER TABLE agent_sessions DROP COLUMN closed_at;
    DELETE FROM agentmonitors_migrations WHERE version = 5;
    DROP TABLE external_event_receipts;
    DROP TABLE external_object_sequences;
    DELETE FROM agentmonitors_migrations WHERE version = 4;
  `);
}

/** Undo the journal migration while retaining the inbox archive (002 §3.2). @internal */
export function restoreVersionTwoDatabase(client: Database): void {
  restoreVersionThreeDatabase(client);
  client.exec(`
    DROP TABLE command_lives;
    DROP TABLE command_pids;
    DROP TABLE restart_sweeps;
    DELETE FROM agentmonitors_migrations WHERE version = 3;
  `);
}

/** Restore the baseline ledger schema before archiving the inbox (004 §3.4). @internal */
export function restoreVersionOneDatabase(client: Database): void {
  restoreVersionTwoDatabase(client);
  client.exec(`
    ALTER TABLE legacy_inbox_items RENAME TO inbox_items;
    DELETE FROM agentmonitors_migrations WHERE version = 2;
  `);
}

/** Derive a pre-ledger fixture before restoring the released table shapes (004 §3.4). @internal */
export function restoreUnversionedDatabase(client: Database): void {
  restoreVersionOneDatabase(client);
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
