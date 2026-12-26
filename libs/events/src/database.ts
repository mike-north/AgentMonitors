import type { EventDatabase } from './types.js';

/** Each entry runs once, in order, and is never edited after release. */
const migrations = [
  `
  CREATE TABLE events_log (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    topic TEXT NOT NULL,
    key TEXT NOT NULL,
    data TEXT NOT NULL,
    dedupe_key TEXT,
    recorded_at INTEGER NOT NULL,
    settled_at INTEGER
  );
  CREATE UNIQUE INDEX events_log_dedupe
    ON events_log (topic, dedupe_key) WHERE dedupe_key IS NOT NULL;
  CREATE INDEX events_log_topic ON events_log (topic, sequence);

  -- One row per reaction ever registered. queued_through is the last event
  -- copied into its queue, so recording an event does not depend on which
  -- process knows about which reaction.
  CREATE TABLE events_reactions (
    name TEXT PRIMARY KEY NOT NULL,
    id TEXT NOT NULL,
    topic TEXT NOT NULL,
    kind TEXT NOT NULL,
    queued_through INTEGER NOT NULL
  );

  CREATE TABLE events_queue (
    reaction TEXT NOT NULL,
    key TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    PRIMARY KEY (reaction, key, sequence)
  ) WITHOUT ROWID;
  CREATE INDEX events_queue_sequence ON events_queue (sequence);

  -- Saved state and retry position of one reaction for one key. Order within
  -- a key is strict, so only its head can be failing.
  CREATE TABLE events_keys (
    reaction TEXT NOT NULL,
    key TEXT NOT NULL,
    state TEXT,
    wake_at INTEGER,
    -- 'event' or 'wake' while an attempt is unfinished or being retried.
    attempting TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    -- When the retry position last changed.
    attempted_at INTEGER,
    last_error TEXT,
    next_attempt_at INTEGER,
    failed INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until INTEGER,
    lease_ms INTEGER,
    PRIMARY KEY (reaction, key)
  ) WITHOUT ROWID;
  `,
];

/**
 * Run `action` under SQLite's writer lock, or in a savepoint of the
 * transaction already open on this connection.
 * @internal
 */
export function inTransaction<T>(db: EventDatabase, action: () => T): T {
  const nested = db.inTransaction;
  db.exec(nested ? 'SAVEPOINT agentmonitors_events' : 'BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec(nested ? 'RELEASE agentmonitors_events' : 'COMMIT');
    return result;
  } catch (error) {
    // SQLite ends the transaction itself after some errors, such as a full disk.
    if (db.inTransaction) {
      db.exec(
        nested
          ? 'ROLLBACK TO agentmonitors_events; RELEASE agentmonitors_events'
          : 'ROLLBACK',
      );
    }
    throw error;
  }
}

/** Create or upgrade this package's tables. @internal */
export function migrate(db: EventDatabase): void {
  inTransaction(db, () => {
    db.exec(
      'CREATE TABLE IF NOT EXISTS events_migrations (version INTEGER PRIMARY KEY)',
    );
    const row = db
      .prepare(
        'SELECT COALESCE(MAX(version), 0) AS version FROM events_migrations',
      )
      .get() as { version: number | bigint };
    const current = Number(row.version);
    if (current > migrations.length) {
      throw new Error(
        `This database holds events schema version ${String(current)}, but this release supports up to ${String(migrations.length)}. Upgrade @agentmonitors/events.`,
      );
    }
    for (const [index, sql] of migrations.entries()) {
      if (index < current) continue;
      db.exec(sql);
      db.prepare('INSERT INTO events_migrations (version) VALUES (?)').run(
        index + 1,
      );
    }
  });
}
