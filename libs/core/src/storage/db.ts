/**
 * Own SQLite connection setup, private artifact creation, and durable schema
 * migration. Filesystem permission migration must precede SQLite ownership of
 * descriptors so external closes cannot invalidate its POSIX lock bookkeeping.
 */
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import Database, { type Database as BetterSQLiteClient } from 'better-sqlite3';
import { BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import {
  ensurePrivateDir,
  isErrnoException,
  PRIVATE_FILE_MODE,
  resetVerifiedPathCachesForTest,
  restrictExistingPathMode,
  withRestrictedUmask,
} from '../security/local-permissions.js';
import { createWorkspaceCommandJournal } from './command-journal-schema.js';
import {
  moveRetryOutbox,
  RetryQueue,
  type OutboxRow,
} from '../runtime/retry-queue.js';
import { HeldObservations, heldBy } from '../runtime/held-batches.js';
import {
  InvalidNotifyStateError,
  readNotifyState,
} from '../runtime/notify-state-reader.js';
import * as schema from './schema.js';

type InternalRuntimeDb = BetterSQLite3Database<typeof schema> & {
  $client: BetterSQLiteClient;
};

declare const runtimeDbBrand: unique symbol;

export interface RuntimeDb {
  readonly [runtimeDbBrand]: true;
}

/**
 * Add `column` (`type`) to `table` if it does not already exist. SQLite has no
 * `ADD COLUMN IF NOT EXISTS`, so we probe with {@link tableHasColumn} first. Used
 * by the unversioned-schema baseline (002 §3.2).
 */
function addColumnIfMissing(
  client: BetterSQLiteClient,
  table: string,
  column: string,
  type: string,
): void {
  if (tableHasColumn(client, table, column)) return;
  try {
    client.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch (error) {
    // A racing opener won the ALTER first; the column is present now, so our
    // add is satisfied. Any other failure is real and must propagate.
    if (!tableHasColumn(client, table, column)) throw error;
  }
}

/** True if `table` exists in this database. */
function tableExists(client: BetterSQLiteClient, table: string): boolean {
  const row = client
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
  return row !== undefined;
}

/** True if `table` exists and has a column named `column`. */
function tableHasColumn(
  client: BetterSQLiteClient,
  table: string,
  column: string,
): boolean {
  if (!tableExists(client, table)) return false;
  const columns = client.pragma(`table_info(${table})`) as { name: string }[];
  return columns.some((c) => c.name === column);
}

/**
 * SQLite file suffixes whose modes we restrict alongside the main database
 * file. `-wal` / `-shm` are created by SQLite itself in WAL mode; `-journal`
 * appears if a connection ever falls back to rollback journaling. Each may
 * contain the same private snapshot/event data as the main file.
 */
const SQLITE_ARTIFACT_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const;

/**
 * Database paths whose artifact modes have already been tightened this process.
 * Spec 002 §3.1 requires tightening once per *startup* (one process); caching
 * lets a re-`createDb` on the same path in a long-lived process skip the
 * per-suffix `lstat`/`open`/`fchmod` cycles. Tests simulating a second startup
 * in one process clear it via {@link resetSqliteArtifactModeCacheForTest}.
 */
const verifiedSqlitePaths = new Set<string>();

/**
 * Tighten the mode of the SQLite database and its sidecar files to owner-only
 * (`0600`) before opening SQLite. Closing an independently opened descriptor
 * releases all POSIX locks held by this process on that inode, including locks
 * SQLite believes it still owns. In particular, losing database and SHM locks
 * can let another process reset the WAL while this connection still uses it.
 * New artifacts are instead protected by the restricted-umask creation window.
 */
function restrictSqliteArtifactModes(dbPath: string): void {
  if (verifiedSqlitePaths.has(dbPath)) return;
  for (const suffix of SQLITE_ARTIFACT_SUFFIXES) {
    const file = `${dbPath}${suffix}`;
    // A second copy of this module in the process has its own empty cache.
    // Leaving a private file unopened keeps the first copy's locks.
    const mode = lstatSync(file, { throwIfNoEntry: false })?.mode;
    if (mode !== undefined && (mode & 0o7777) === PRIVATE_FILE_MODE) continue;
    restrictExistingPathMode(file, PRIVATE_FILE_MODE);
  }
  verifiedSqlitePaths.add(dbPath);
}

/**
 * Resolve one physical path for SQLite and its permission migration. File and
 * directory symlinks select the actual database target, including its sidecars;
 * merely caching the target while chmod-ing an alias would leave it unprotected.
 * Reusing this path prevents repeat migration under another spelling while a
 * connection is live. The parent exists before lookup; a new database uses its
 * real parent plus filename until the file is created. Hard-link aliases are not
 * supported because SQLite itself requires one filename for a database's WAL.
 */
function resolveSqlitePath(dbPath: string): string {
  try {
    return realpathSync(dbPath);
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') {
      throw error;
    }
    // A dangling file alias has no stable canonical identity. Refuse it rather
    // than cache the alias and later re-tighten its newly created live target.
    if (lstatSync(dbPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw error;
    }
    return path.join(realpathSync(path.dirname(dbPath)), path.basename(dbPath));
  }
}

/**
 * Test-only: clear the per-process verified-path caches (this module's SQLite
 * cache and the shared directory cache in `local-permissions`) so a test that
 * re-opens the same on-disk database to prove tighten-on-startup migration —
 * something that is a fresh process in production — re-runs the tightening.
 * Not re-exported from the package entry point; imported directly by tests.
 */
export function resetSqliteArtifactModeCacheForTest(): void {
  verifiedSqlitePaths.clear();
  resetVerifiedPathCachesForTest();
}

/**
 * Create a database connection and ensure tables exist.
 *
 * On-disk databases are created owner-only (issue #292): the containing
 * directory is forced to `0700`, and the database file plus its WAL/SHM sidecars
 * to `0600`. The open + schema build runs under a restricted (`0o077`) umask so
 * files SQLite creates itself are private from birth. Existing artifacts are
 * tightened before opening the connection, migrating older world-readable
 * files without releasing any locks owned by the new SQLite connection.
 *
 * @param dbPath - Path to the SQLite database file, or ':memory:' for in-memory
 */
export function createDb(dbPath: string): RuntimeDb {
  // The public brand keeps Drizzle's schema types out of declaration rollups.
  return drizzle(openWorkspaceDatabase(dbPath), {
    schema,
  }) as unknown as RuntimeDb;
}

/** Open a native connection under the shared permission and schema contract (002 §3.1–3.2). @internal */
export function openWorkspaceDatabase(dbPath: string): BetterSQLiteClient {
  if (dbPath === ':memory:') {
    return openSqlite(dbPath);
  }
  ensurePrivateDir(path.dirname(dbPath));
  const canonicalPath = resolveSqlitePath(dbPath);
  ensurePrivateDir(path.dirname(canonicalPath));
  restrictSqliteArtifactModes(canonicalPath);
  return withRestrictedUmask(() => openSqlite(canonicalPath));
}

const inboxArchiveVersion = 2;

/** The retired inbox as released versions create it. Migrations 1 and 8 use it, so it is frozen. */
const createInboxTable = `
    CREATE TABLE IF NOT EXISTS inbox_items (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      monitor_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      urgency TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      snapshot TEXT NOT NULL DEFAULT '{}',
      tags TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      acked_at INTEGER,
      completed_at INTEGER
    )
  `;

/** The current tables that a lock-unsafe release (core 0.11–0.13) writes (002 §3.2). */
const lockUnsafeReleaseTables = [
  'agent_sessions',
  'ephemeral_monitors',
  'monitor_events',
  'monitor_snapshots',
  'monitor_state',
  'object_event_suppressions',
  'observation_history',
  'session_event_state',
  'session_object_cursor',
] as const;

/**
 * Fail row writes from releases that tightened file modes after opening SQLite
 * (002 §3.2). Such a process has silently lost the locks that keep other
 * processes from removing the WAL it is using, so its later commits can replace
 * theirs. It cannot be changed, but it does evaluate triggers. Those releases
 * bundle SQLite 3.49 or older and core 0.15 on bundles a newer one, so the
 * library version separates them. Core 0.10 and earlier never dropped their
 * locks but bundle an old SQLite too, so they are refused as well. The pattern
 * accepts only a two-digit minor version, so it never matches a future 3.100.
 */
function fenceLockUnsafeReleases(sqlite: BetterSQLiteClient): void {
  const tables: string[] = [...lockUnsafeReleaseTables];
  // Those releases create the archived inbox again when they open the database,
  // and could then write it unfenced. An index or view an operator gave that
  // name cannot carry the fence and already keeps the table from being created.
  const nameTaken = sqlite
    .prepare(
      `SELECT 1 FROM main.sqlite_schema
       WHERE name = 'inbox_items' COLLATE NOCASE AND type IN ('index', 'view')`,
    )
    .get();
  if (nameTaken === undefined) {
    sqlite.exec(createInboxTable);
    tables.push('inbox_items');
  }
  for (const table of tables) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      sqlite.exec(`
        CREATE TRIGGER fence_${table}_${operation.toLowerCase()}
        BEFORE ${operation} ON ${table}
        WHEN sqlite_version() GLOB '3.[0-4][0-9].*'
        BEGIN
          SELECT RAISE(ABORT, 'This database was upgraded by a newer Agent Monitors release. Stop this older process and start it again with the newer release.');
        END
      `);
    }
  }
}

/**
 * Move waiting retries to the events package (002 §3.2). An older process may
 * still be running: it reads the emptied table as nothing to retry. An insert is
 * refused, so its failed batch rolls back and is observed again, not stranded.
 */
function moveRetriesToEvents(
  sqlite: BetterSQLiteClient,
  queues: EventQueues | undefined,
): void {
  if (!queues) throw new Error('The event queues were not created.');
  const rows = sqlite
    .prepare<[], OutboxRow>(
      `SELECT workspace_path, monitor_id, envelope, last_error, created_at,
              admission_sequence
         FROM materialization_retry_outbox
        ORDER BY admission_sequence IS NOT NULL, admission_sequence,
                 created_at, id`,
    )
    .all();
  moveRetryOutbox(queues.retries, rows);
  sqlite.exec(`
    DELETE FROM materialization_retry_outbox;
    CREATE TRIGGER fence_materialization_retry_outbox_insert_11
    BEFORE INSERT ON materialization_retry_outbox
    BEGIN
      SELECT RAISE(ABORT, 'This database was upgraded by a newer Agent Monitors release. Stop this older process and start it again with the newer release.');
    END
  `);
}

/**
 * Move held batches to the events package (002 §3.2). State that cannot be read
 * is left as it is, to be reported for its own monitor. An older process that is
 * still running sees no batch. It may not save a new one where nothing would read
 * it, or retire a declaration whose batch it would leave behind.
 */
function moveHeldBatchesToEvents(
  sqlite: BetterSQLiteClient,
  queues: EventQueues | undefined,
): void {
  if (!queues) throw new Error('The event queues were not created.');
  const rows = sqlite
    .prepare<
      [],
      {
        id: string;
        monitor_id: string;
        workspace_path: string | null;
        notify_state: string;
      }
    >('SELECT id, monitor_id, workspace_path, notify_state FROM monitor_state')
    .all();
  const save = sqlite.prepare(
    'UPDATE monitor_state SET notify_state = ? WHERE id = ?',
  );
  for (const row of rows) {
    const route = {
      monitorId: row.monitor_id,
      workspacePath: row.workspace_path,
    };
    let state;
    try {
      state = readNotifyState(
        row.notify_state,
        route.monitorId,
        route.workspacePath,
      );
    } catch (error) {
      if (!(error instanceof InvalidNotifyStateError)) throw error;
      continue;
    }
    const { pendingDebounce, pendingRollup, ...timing } = state;
    if (!pendingDebounce && !pendingRollup) continue;
    queues.held.write(route, state);
    save.run(JSON.stringify(timing), row.id);
  }
  const fence = (name: string, event: string, condition: string) => {
    sqlite.exec(`
      CREATE TRIGGER ${name} BEFORE ${event} WHEN ${condition}
      BEGIN
        SELECT RAISE(ABORT, 'This database was upgraded by a newer Agent Monitors release. Stop this older process and start it again with the newer release.');
      END
    `);
  };
  const holds = `CASE WHEN json_valid(NEW.notify_state)
    THEN COALESCE(json_type(NEW.notify_state, '$.pendingDebounce'),
                  json_type(NEW.notify_state, '$.pendingRollup'))
    END IS NOT NULL`;
  fence('fence_monitor_state_held_insert_12', 'INSERT ON monitor_state', holds);
  fence(
    'fence_monitor_state_held_update_12',
    'UPDATE OF notify_state ON monitor_state',
    holds,
  );
  // Current code discards the batch first, with a receipt (002 §6.4).
  fence(
    'fence_ephemeral_monitors_held_update_12',
    'UPDATE OF status ON ephemeral_monitors',
    `NEW.status = 'reaped' AND ${heldBy('NEW.id')}`,
  );
}

/** The first migration that needs the events package's tables. */
const retriesToEventsVersion = 11;

interface EventQueues {
  retries: RetryQueue;
  held: HeldObservations;
}

/** Append one migration for each schema version (002 §3.2). */
const migrations = [
  {
    version: 1,
    apply: (sqlite: BetterSQLiteClient) => {
      buildSchema(drizzle(sqlite, { schema }), sqlite);
    },
  },
  {
    version: inboxArchiveVersion,
    apply: (sqlite: BetterSQLiteClient) => {
      sqlite.exec('ALTER TABLE inbox_items RENAME TO legacy_inbox_items');
    },
  },
  {
    version: 3,
    apply: createWorkspaceCommandJournal,
  },
  {
    version: 4,
    apply: (sqlite: BetterSQLiteClient) => {
      // Receipt and sequence storage is independent of source checkpoints (002 §15).
      sqlite.exec(`
        CREATE TABLE external_event_receipts (
          id TEXT PRIMARY KEY NOT NULL,
          workspace_identity TEXT NOT NULL,
          monitor_id TEXT NOT NULL,
          source TEXT NOT NULL,
          upstream_event_id TEXT NOT NULL,
          semantic_hash TEXT NOT NULL,
          object_id TEXT NOT NULL,
          object_sequence INTEGER NOT NULL,
          event_kind TEXT NOT NULL,
          change_kind TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          outcome TEXT NOT NULL,
          event_ids TEXT NOT NULL DEFAULT '[]',
          attempt_count INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          next_attempt_at INTEGER,
          accepted_at INTEGER NOT NULL,
          materialized_at INTEGER,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX idx_external_event_receipt_key
          ON external_event_receipts (workspace_identity, monitor_id, source, upstream_event_id);

        CREATE TABLE external_object_sequences (
          id TEXT PRIMARY KEY NOT NULL,
          workspace_identity TEXT NOT NULL,
          monitor_id TEXT NOT NULL,
          source TEXT NOT NULL,
          object_id TEXT NOT NULL,
          highest_sequence INTEGER NOT NULL,
          receipt_id TEXT NOT NULL,
          upstream_event_id TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX idx_external_object_sequence_key
          ON external_object_sequences (workspace_identity, monitor_id, source, object_id);
      `);
    },
  },
  {
    version: 5,
    apply: (sqlite: BetterSQLiteClient) => {
      // Registration and explicit end times let the daemon order session
      // lifecycle writes itself (002 §6.1). Existing rows have no registration.
      addColumnIfMissing(sqlite, 'agent_sessions', 'registered_at', 'INTEGER');
      addColumnIfMissing(sqlite, 'agent_sessions', 'closed_at', 'INTEGER');
      // Before this release an explicit end left the row `dormant` with no
      // marker, indistinguishable from idle dormancy. Treat every dormant row
      // as closed at its dormancy time so a late hook cannot reactivate a
      // session that ended before the upgrade; a real resume still reopens it
      // because SessionStart registers later than that time.
      sqlite.exec(`
        UPDATE agent_sessions
           SET closed_at = COALESCE(dormant_at, updated_at)
         WHERE status = 'dormant' AND closed_at IS NULL
      `);
    },
  },
  {
    version: 6,
    apply: (sqlite: BetterSQLiteClient) => {
      // Host-process evidence for session liveness (002 §6.3). Existing
      // sessions keep NULL: no hook has recorded evidence for them yet.
      for (const [column, type] of [
        ['host_process_kind', 'TEXT'],
        ['host_process_pid', 'INTEGER'],
        ['host_process_start_time', 'TEXT'],
        ['host_process_detail', 'TEXT'],
        ['host_process_observed_at', 'INTEGER'],
      ] as const) {
        addColumnIfMissing(sqlite, 'agent_sessions', column, type);
      }
    },
  },
  {
    version: 7,
    apply: (sqlite: BetterSQLiteClient) => {
      // Suspension on host loss (002 §6.3): the verified surface that recorded
      // the host process, and the suspension time and its fixed expiry.
      // Existing sessions keep NULL: none is suspended.
      for (const [column, type] of [
        ['host_process_surface', 'TEXT'],
        ['suspended_at', 'INTEGER'],
        ['suspension_expires_at', 'INTEGER'],
      ] as const) {
        addColumnIfMissing(sqlite, 'agent_sessions', column, type);
      }
    },
  },
  {
    version: 8,
    apply: fenceLockUnsafeReleases,
  },
  {
    version: 9,
    apply: (sqlite: BetterSQLiteClient) => {
      // Migration 5 copied `dormant_at` / `updated_at`, which hold seconds,
      // into `closed_at`, which holds milliseconds (002 §3.2). Only values too
      // small to be a millisecond time are scaled, so real ends are untouched.
      sqlite.exec(`
        UPDATE agent_sessions
           SET closed_at = closed_at * 1000
         WHERE closed_at < 100000000000
      `);
    },
  },
  {
    version: 10,
    apply: (sqlite: BetterSQLiteClient) => {
      // Delivery looks up one projection per candidate event. Without this
      // index each lookup scans the table, so a claim over a large backlog
      // takes time proportional to its square (002 §9).
      sqlite.exec(`
        CREATE INDEX IF NOT EXISTS idx_session_event_state_event
          ON session_event_state (event_id, session_id)
      `);
    },
  },
  {
    version: retriesToEventsVersion,
    apply: moveRetriesToEvents,
  },
  {
    version: 12,
    apply: moveHeldBatchesToEvents,
  },
];

const migrationLedger = 'agentmonitors_migrations';
const createMigrationLedger = `CREATE TABLE ${migrationLedger} (
  version INTEGER PRIMARY KEY CHECK (version > 0)
)`;

/** Compare the catalog DDL to verify the key and check constraint (002 §3.2). */
function normalizeLedgerSql(sql: string): string {
  return sql
    .toLowerCase()
    .replace(`"${migrationLedger}"`, migrationLedger)
    .replaceAll(/[ \t\r\n\f]+/g, ' ')
    .replaceAll(/ ?([()>]) ?/g, '$1')
    .trim();
}

const expectedLedgerSql = normalizeLedgerSql(createMigrationLedger);

function readSchemaVersion(sqlite: BetterSQLiteClient): number | undefined {
  const ledger = sqlite
    .prepare<[string], { name: string; type: string; sql: string | null }>(
      `SELECT name, type, sql FROM main.sqlite_schema
       WHERE name = ? COLLATE NOCASE AND type IN ('table', 'view', 'index')`,
    )
    .get(migrationLedger);
  if (ledger === undefined) return undefined;
  if (
    ledger.type !== 'table' ||
    ledger.sql === null ||
    normalizeLedgerSql(ledger.sql) !== expectedLedgerSql
  ) {
    throw new Error(
      `Database ${sqlite.name} has an unexpected schema for migration ledger table ${ledger.name}.`,
    );
  }
  const version = sqlite
    .prepare<
      [],
      number
    >(`SELECT COALESCE(MAX(version), 0) FROM ${migrationLedger}`)
    .pluck()
    .get();
  if (version === undefined || !Number.isSafeInteger(version) || version < 0) {
    throw new Error(
      `Database ${sqlite.name} has invalid schema version ${String(version)}.`,
    );
  }
  if (version > migrations.length) {
    throw new Error(
      `Database ${sqlite.name} has schema version ${String(version)}, newer than the supported version ${String(migrations.length)}. Upgrade Agent Monitors to open it.`,
    );
  }
  return version;
}

function checkPendingInboxArchive(
  sqlite: BetterSQLiteClient,
  version: number,
): void {
  if (version >= inboxArchiveVersion) return;
  const conflicts = sqlite
    .prepare<[], { name: string; type: string }>(
      `SELECT name, type FROM main.sqlite_schema
       WHERE name = 'legacy_inbox_items' COLLATE NOCASE
         AND type IN ('table', 'index', 'view')
       ORDER BY type, name`,
    )
    .all();
  // The preflight can observe an archive committed by another opener after
  // reading the ledger. In that case the archive is already in place.
  if (
    conflicts.length > 0 &&
    (readSchemaVersion(sqlite) ?? 0) < inboxArchiveVersion
  ) {
    const objects = conflicts
      .map(({ type, name }) => `${type} "${name}"`)
      .join(', ');
    throw new Error(
      `Database ${sqlite.name} reserves legacy_inbox_items for the removed inbox archive. Rename or recreate ${objects} under a different name, preserving any dependent objects, then reopen the database.`,
    );
  }
}

const SQLITE_BUSY_TIMEOUT_MS = 5000;

/** A journal-mode transition can return SQLITE_BUSY without calling SQLite's busy handler (002 §3.2). */
function enableWal(sqlite: BetterSQLiteClient): void {
  const deadline = performance.now() + SQLITE_BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      sqlite.pragma('journal_mode = WAL');
      return;
    } catch (error) {
      const remaining = deadline - performance.now();
      if (
        !(error instanceof Database.SqliteError) ||
        error.code !== 'SQLITE_BUSY' ||
        remaining <= 0
      ) {
        throw error;
      }
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        Math.min(10, remaining),
      );
    }
  }
}

function migrateSchema(sqlite: BetterSQLiteClient): void {
  const defaultSynchronous = sqlite.pragma('synchronous', {
    simple: true,
  }) as number;
  sqlite.pragma('synchronous = FULL');
  let queues: EventQueues | undefined;
  // Check under the writer lock after connection setup and between steps
  // so this opener also refuses a concurrently committed newer version (002 §3.2).
  const advance = sqlite.transaction(() => {
    const version = readSchemaVersion(sqlite);
    const current = version ?? 0;
    const next = migrations[current];
    if (!next) return 'done';
    checkPendingInboxArchive(sqlite, current);
    if (next.version !== current + 1) {
      throw new Error(
        `Missing database migration for schema version ${String(current + 1)}.`,
      );
    }
    if (next.version >= retriesToEventsVersion && !queues) return 'queues';
    if (version === undefined) sqlite.exec(createMigrationLedger);
    next.apply(sqlite, queues);
    sqlite
      .prepare(`INSERT INTO ${migrationLedger} (version) VALUES (?)`)
      .run(next.version);
    return 'applied';
  });
  // Each step commits before the next ledger check.
  for (;;) {
    const outcome = advance.immediate();
    if (outcome === 'done') break;
    // They cannot be created inside a migration's transaction. Waiting until
    // they are needed keeps their tables out of a database refused earlier.
    if (outcome === 'queues') {
      queues = {
        retries: new RetryQueue(sqlite),
        held: new HeldObservations(sqlite),
      };
    }
  }
  sqlite.pragma(`synchronous = ${String(defaultSynchronous)}`);
}

function openSqlite(filename: string): BetterSQLiteClient {
  const sqlite = new Database(filename, { timeout: SQLITE_BUSY_TIMEOUT_MS });
  try {
    checkPendingInboxArchive(sqlite, readSchemaVersion(sqlite) ?? 0);
    enableWal(sqlite);
    sqlite.pragma('foreign_keys = ON');
    migrateSchema(sqlite);
    return sqlite;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

/**
 * Migration 1 brings unversioned databases to the runtime baseline (002 §3.2).
 */
function buildSchema(db: InternalRuntimeDb, sqlite: BetterSQLiteClient): void {
  // Preserve the version 1 schema here. The next migration retires this table.
  sqlite.exec(createInboxTable);

  db.run(sql`
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY,
      adapter TEXT NOT NULL,
      host_session_id TEXT NOT NULL,
      agent_identity TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'lead',
      workspace_path TEXT,
      hook_state_path TEXT NOT NULL,
      status TEXT NOT NULL,
      baseline_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      last_recap_at INTEGER,
      dormant_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      registration_sequence INTEGER
    )
  `);
  // Additive migration (002 §2.7): a session reserves its registration
  // position in the event materialization order, so a delayed retry can tell
  // whether the session existed when its observation was admitted. Sessions
  // registered by an earlier version keep NULL and fall back to their
  // registration time.
  addColumnIfMissing(
    sqlite,
    'agent_sessions',
    'registration_sequence',
    'INTEGER',
  );
  // An unbound session has no transport endpoint; old rows remain unbound.
  addColumnIfMissing(sqlite, 'agent_sessions', 'control_socket_path', 'TEXT');
  addColumnIfMissing(sqlite, 'agent_sessions', 'thread_id', 'TEXT');

  // Workspace-namespacing migration for `monitor_state` (issue #345 / #307).
  // Rebuilds the table under the `(monitor_id, workspace_path)` key while
  // preserving each row's durable `notify_state` batch — see
  // `migrateMonitorStateToWorkspaceScope` for why `source_state` (and only
  // `source_state`) is reset.
  migrateMonitorStateToWorkspaceScope(db, sqlite);

  // An empty target key carries the acquisition clock from older stores (002 §2.1).
  const legacyAcquisition =
    tableExists(sqlite, 'monitor_acquisition') &&
    !tableHasColumn(sqlite, 'monitor_acquisition', 'target_key');
  if (legacyAcquisition)
    sqlite.exec(
      'ALTER TABLE monitor_acquisition RENAME TO legacy_monitor_acquisition',
    );
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS monitor_acquisition (
      workspace_path TEXT NOT NULL,
      monitor_id TEXT NOT NULL,
      target_key TEXT NOT NULL DEFAULT '',
      attempted_at_ms INTEGER NOT NULL,
      reservation TEXT,
      dispatching INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (workspace_path, monitor_id, target_key)
    )
  `);
  if (legacyAcquisition) {
    sqlite.exec(`
      INSERT INTO monitor_acquisition (workspace_path, monitor_id, attempted_at_ms)
      SELECT workspace_path, monitor_id, attempted_at_ms FROM legacy_monitor_acquisition;
      DROP TABLE legacy_monitor_acquisition
    `);
  }

  // Ephemeral (agent-declared, session-scoped) monitors (007 §4). Additive —
  // a brand-new table, so a durable DB from an earlier version simply gains it
  // on the next open. Keyed to the declaring session; survives a daemon restart
  // while that session lives (007 §4.4, BP1).
  db.run(sql`
    CREATE TABLE IF NOT EXISTS ephemeral_monitors (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      workspace_path TEXT,
      source_name TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT '{}',
      urgency TEXT NOT NULL,
      urgency_max TEXT NOT NULL,
      instruction TEXT NOT NULL DEFAULT '',
      display_name TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      reaped_at INTEGER
    )
  `);

  db.run(sql`
    CREATE TABLE IF NOT EXISTS observation_history (
      id TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      workspace_path TEXT,
      source_name TEXT NOT NULL,
      observation_data TEXT NOT NULL DEFAULT '{}',
      result TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      unretained_object_key TEXT,
      unretained_event_watermark INTEGER
    )
  `);

  // Durable, self-expiring per-object event suppressions (issue #414). Additive —
  // a brand-new table, so a durable DB from an earlier version simply gains it on
  // the next open. `verify --use-workspace-daemon` installs a tombstone here so
  // the daemon retracts its scratch file's pending deletion event without verify
  // blocking a whole poll interval for it (see the schema doc).
  db.run(sql`
    CREATE TABLE IF NOT EXISTS object_event_suppressions (
      id TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      object_key TEXT NOT NULL,
      workspace_path TEXT,
      reason TEXT NOT NULL DEFAULT 'verify-scratch',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `);

  // Durable verify-artifact ownership (issue #562). Additive: a brand-new table
  // and indexes, so a database written by any released version gains them on
  // the next open without touching existing rows. The unique key backs the
  // exact-key filter and refuses a second owner for one artifact; the partial
  // index finds the few rows still awaiting cleanup without scanning retired
  // ones, which are retained indefinitely.
  db.run(sql`
    CREATE TABLE IF NOT EXISTS verify_artifacts (
      run_id TEXT PRIMARY KEY NOT NULL,
      owner_session_id TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      monitor_id TEXT NOT NULL,
      object_key TEXT NOT NULL,
      registered_at INTEGER NOT NULL,
      cleanup_requested_at INTEGER,
      cleanup_cause TEXT
    )
  `);
  db.run(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_verify_artifacts_object
      ON verify_artifacts (workspace_path, monitor_id, object_key)
  `);
  db.run(sql`
    CREATE INDEX IF NOT EXISTS idx_verify_artifacts_awaiting_cleanup
      ON verify_artifacts (workspace_path, owner_session_id)
      WHERE cleanup_requested_at IS NULL
  `);

  // Additive migration (issue #345 / #307): an `observation_history` table created
  // before workspace namespacing lacks `workspace_path`. Add it if missing so
  // post-upgrade rows are scoped; legacy rows keep NULL and simply fall out of any
  // workspace-scoped history/explain query (a soft one-time reset of the audit
  // trail, consistent with the monitor_state re-baseline above).
  addColumnIfMissing(sqlite, 'observation_history', 'workspace_path', 'TEXT');
  // Additive migration (002 §2, unretained admission outcomes): a drop row
  // records the raw object key it names and the high-water mark of the event
  // materialization order when it was admitted, so an event for that key
  // admitted later can supersede it.
  // Older rows keep NULL and are not drop rows.
  addColumnIfMissing(
    sqlite,
    'observation_history',
    'unretained_object_key',
    'TEXT',
  );
  addColumnIfMissing(
    sqlite,
    'observation_history',
    'unretained_event_watermark',
    'INTEGER',
  );
  // Doctor and explain read a monitor's outstanding drops on every call: the
  // partial index holds only drop rows, and the outcome index finds a later
  // superseding span without scanning the monitor's whole history.
  db.run(sql`
    CREATE INDEX IF NOT EXISTS idx_observation_history_unretained
      ON observation_history (workspace_path, monitor_id, created_at, id)
      WHERE unretained_event_watermark IS NOT NULL
  `);
  db.run(sql`
    CREATE INDEX IF NOT EXISTS idx_observation_history_outcome
      ON observation_history (monitor_id, workspace_path, result, created_at, id)
  `);

  sqlite.exec(
    createTableSql('monitor_events', MONITOR_EVENT_COLUMNS, {
      ifNotExists: true,
    }),
  );

  // Additive migration (G10 PR-B, 002 §1.1.7): a `monitor_events` table created
  // before PR-B lacks the persisted `baseline_strategy` column. Add it if
  // missing so the per-recipient `net` collapse can read each event's strategy
  // at claim time; legacy rows keep NULL and are treated as `incremental`.
  addColumnIfMissing(sqlite, 'monitor_events', 'baseline_strategy', 'TEXT');
  // Legacy events never grant permission to wake a session.
  addColumnIfMissing(
    sqlite,
    'monitor_events',
    'wake_on_delivery',
    'INTEGER NOT NULL DEFAULT 0',
  );
  const retainedTriggers = suspendMaterializationMigrationTriggers(sqlite);
  migrateEventMaterializationOrder(sqlite);
  // Additive migration (002 §2, unretained admission outcomes), after the order
  // migration. The rebuild target declares this column, so a rebuilt table
  // always has it; this step serves a table that already had the order
  // sequence before the column existed. An event completed from the retry
  // outbox records where its observation was admitted. Older rows keep NULL
  // (admitted where they committed).
  addColumnIfMissing(sqlite, 'monitor_events', 'admission_sequence', 'INTEGER');
  // Earlier rows lack acquisition provenance and retain their legacy timing rule.
  addColumnIfMissing(sqlite, 'monitor_events', 'acquired_at_ms', 'INTEGER');
  // Additive migration (issue #451): a `monitor_events` table created before
  // this column existed lacks `definition_fingerprint`. Add it if missing so
  // `monitor explain` can detect pending events that predate the monitor's
  // current definition; legacy rows keep NULL (treated as "unknown", never
  // flagged as stale).
  addColumnIfMissing(
    sqlite,
    'monitor_events',
    'definition_fingerprint',
    'TEXT',
  );
  // Created after the order migration, which rebuilds `monitor_events`. Finds a
  // later event for a dropped observation's object key (002 §2), covering the
  // admission position the supersession check compares.
  db.run(sql`
    CREATE INDEX IF NOT EXISTS idx_monitor_events_object_sequence
      ON monitor_events (
        monitor_id, workspace_path, object_key, sequence, admission_sequence
      )
  `);

  sqlite.exec(
    createTableSql('monitor_snapshots', MONITOR_SNAPSHOT_COLUMNS, {
      ifNotExists: true,
    }),
  );

  migrateSnapshotMaterializationOrder(sqlite);
  for (const trigger of retainedTriggers) sqlite.exec(trigger.sql);

  db.run(sql`
    CREATE TABLE IF NOT EXISTS materialization_retry_outbox (
      id TEXT PRIMARY KEY,
      workspace_path TEXT,
      monitor_id TEXT NOT NULL,
      source_name TEXT NOT NULL,
      envelope TEXT NOT NULL,
      envelope_bytes INTEGER NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      next_attempt_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      admission_sequence INTEGER
    )
  `);
  // Additive migration (002 §2): a retained observation reserves its position
  // in the event materialization order at admission. Rows queued before this
  // column keep NULL; their completions count as admitted before any drop.
  addColumnIfMissing(
    sqlite,
    'materialization_retry_outbox',
    'admission_sequence',
    'INTEGER',
  );

  db.run(sql`
    CREATE INDEX IF NOT EXISTS idx_materialization_retry_due
      ON materialization_retry_outbox (
        monitor_id, COALESCE(workspace_path, ''), status,
        next_attempt_at, created_at, id
      )
  `);

  db.run(sql`
    CREATE TABLE IF NOT EXISTS post_requests (
      workspace_path TEXT NOT NULL,
      request_key TEXT NOT NULL,
      event_id TEXT NOT NULL,
      PRIMARY KEY (workspace_path, request_key)
    )
  `);

  db.run(sql`
    CREATE TABLE IF NOT EXISTS session_event_state (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      first_notified_at INTEGER,
      acknowledged_at INTEGER,
      last_claim_at INTEGER,
      last_claim_lifecycle TEXT,
      interpret_decision TEXT,
      interpret_reason TEXT,
      interpret_digest TEXT,
      net_suppressed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  // Additive migration (G14, 002 §1.1.8): a `session_event_state` table created
  // by an earlier version lacks the per-recipient Interpret columns. `CREATE
  // TABLE IF NOT EXISTS` will not add them, so add each missing column to keep
  // pre-existing durable DBs forward-compatible (restart-safety, BP1).
  addColumnIfMissing(
    sqlite,
    'session_event_state',
    'interpret_decision',
    'TEXT',
  );
  addColumnIfMissing(sqlite, 'session_event_state', 'interpret_reason', 'TEXT');
  addColumnIfMissing(sqlite, 'session_event_state', 'interpret_digest', 'TEXT');

  addColumnIfMissing(
    sqlite,
    'session_event_state',
    'message_retry_ms',
    'INTEGER',
  );
  addColumnIfMissing(
    sqlite,
    'session_event_state',
    'message_max_resurfaces',
    'INTEGER NOT NULL DEFAULT 0',
  );
  addColumnIfMissing(
    sqlite,
    'session_event_state',
    'message_claims',
    'INTEGER NOT NULL DEFAULT 0',
  );
  addColumnIfMissing(
    sqlite,
    'session_event_state',
    'message_due_at_ms',
    'INTEGER',
  );

  // Per-recipient baseline cursor + per-recipient delta (G10, 002 §1.1.2).
  db.run(sql`
    CREATE TABLE IF NOT EXISTS session_object_cursor (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      monitor_id TEXT NOT NULL,
      object_key TEXT NOT NULL,
      workspace_path TEXT,
      baseline_snapshot_id TEXT,
      baseline_content TEXT NOT NULL DEFAULT '',
      baseline_event_created_at INTEGER,
      baseline_event_sequence INTEGER,
      updated_at INTEGER NOT NULL
    )
  `);

  // Additive migration (002 §1.1.2): a cursor table created before cursors
  // recorded their stable event-order position lacks these columns. Add them,
  // then fill the position of every cursor whose baseline names a retained
  // event (a claim-advance or a baseline-event seed). A cursor seeded from the
  // prior snapshot (no baseline event) keeps NULL: no position, so the next
  // claim advances it, as before.
  addColumnIfMissing(
    sqlite,
    'session_object_cursor',
    'baseline_event_created_at',
    'INTEGER',
  );
  addColumnIfMissing(
    sqlite,
    'session_object_cursor',
    'baseline_event_sequence',
    'INTEGER',
  );
  db.run(sql`
    UPDATE session_object_cursor
       SET baseline_event_created_at = (
             SELECT created_at FROM monitor_events
              WHERE monitor_events.id = session_object_cursor.baseline_snapshot_id
           ),
           baseline_event_sequence = (
             SELECT sequence FROM monitor_events
              WHERE monitor_events.id = session_object_cursor.baseline_snapshot_id
           )
     WHERE baseline_event_sequence IS NULL
       AND baseline_snapshot_id IN (SELECT id FROM monitor_events)
  `);

  // Unique on the cursor key. SQLite treats NULLs as DISTINCT in a UNIQUE index,
  // which would let duplicate cursors accumulate for global (NULL-workspace)
  // sessions; `COALESCE(workspace_path, '')` collapses the NULL case so a global
  // recipient gets exactly one cursor per (session, monitor, object).
  db.run(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_object_cursor_key
      ON session_object_cursor (
        session_id, monitor_id, object_key, COALESCE(workspace_path, '')
      )
  `);

  // Bootstrap once from the original claim, never the last recap. Subsequent
  // opens must preserve a later re-claim's cycle start. The surrounding schema
  // transaction makes column creation and backfill atomic across openers.
  if (!tableHasColumn(sqlite, 'session_event_state', 'claim_started_at_ms')) {
    addColumnIfMissing(
      sqlite,
      'session_event_state',
      'claim_started_at_ms',
      'INTEGER',
    );
    sqlite.exec(`UPDATE session_event_state
      SET claim_started_at_ms = first_notified_at * 1000
      WHERE first_notified_at IS NOT NULL`);
  }

  // Additive migration (G10, 002 §1.1.2): a `session_event_state` table created
  // before G10 lacks the per-recipient `diff_text` column. Add it if missing so
  // pre-existing durable DBs stay forward-compatible; legacy rows keep a NULL
  // here and delivery/explain fall back to the shared `monitor_events.diff_text`.
  addColumnIfMissing(sqlite, 'session_event_state', 'diff_text', 'TEXT');

  // Additive migration (G10 PR-B, 002 §1.1.7): a `session_event_state` table
  // created before PR-B lacks the per-recipient `net`-collapse suppression
  // marker. Add it if missing; legacy rows keep NULL (never net-suppressed).
  addColumnIfMissing(
    sqlite,
    'session_event_state',
    'net_suppressed_at',
    'INTEGER',
  );
}

/**
 * A legacy `monitor_state` row (keyed by `monitor_id` ALONE — its PRIMARY KEY,
 * no `workspace_path` column), read before the table is rebuilt so its durable
 * `notify_state` batch can be carried forward.
 */
interface LegacyMonitorStateRow {
  monitor_id: string;
  last_observation_at: number | null;
  notify_state: string;
  updated_at: number;
}

/**
 * Keep retained trigger dependencies valid across the two ordering-table rebuilds.
 * A trigger can belong to any table while reading either rebuilt table; SQLite
 * validates those references during RENAME, when a dropped name is temporarily
 * absent. Suspending every persisted main-schema trigger avoids guessing SQL
 * dependencies and prevents copied rows from replaying trigger side effects.
 *
 * The caller's existing immediate schema transaction owns suspension, both
 * rebuilds, and exact-SQL restoration after both final table names exist. Any
 * failure rolls back the original definitions with their rows and indexes.
 * Current and new schemas leave triggers untouched when no legacy table needs
 * rebuilding. Connection pragmas and public schema contracts are unchanged.
 */
function suspendMaterializationMigrationTriggers(
  sqlite: BetterSQLiteClient,
): { name: string; sql: string }[] {
  const needsRebuild = ['monitor_events', 'monitor_snapshots'].some(
    (table) =>
      tableExists(sqlite, table) && !tableHasColumn(sqlite, table, 'sequence'),
  );
  if (!needsRebuild) return [];

  const triggers = sqlite
    .prepare<[], { name: string; sql: string }>(
      `SELECT name, sql FROM main.sqlite_schema
       WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY name`,
    )
    .all();
  for (const trigger of triggers) {
    const identifier = `"${trigger.name.replaceAll('"', '""')}"`;
    sqlite.exec(`DROP TRIGGER main.${identifier}`);
  }
  return triggers;
}

/**
 * One column of a table this module creates: its name and the rest of its SQL
 * column definition. The lists below are the single source for both the fresh
 * `CREATE TABLE` and the materialization-order rebuild target, so the two cannot
 * drift apart. Columns that later changes add in place (`addColumnIfMissing`)
 * stay out of these lists: the rebuild carries them when the old table has them,
 * and the additive step adds them when it does not. `admission_sequence` is the
 * exception: it is part of the base `monitor_events` shape, so a fresh table and
 * every rebuild target declare it, and its additive step only serves a table
 * that already had the order sequence before the column existed.
 */
interface ColumnDefinition {
  readonly name: string;
  readonly definition: string;
}

/** `monitor_events` as a fresh database creates it (002 §15). */
const MONITOR_EVENT_COLUMNS: readonly ColumnDefinition[] = [
  { name: 'sequence', definition: 'INTEGER PRIMARY KEY AUTOINCREMENT' },
  { name: 'id', definition: 'TEXT NOT NULL UNIQUE' },
  { name: 'workspace_path', definition: 'TEXT' },
  { name: 'monitor_id', definition: 'TEXT NOT NULL' },
  { name: 'source_name', definition: 'TEXT NOT NULL' },
  { name: 'urgency', definition: 'TEXT NOT NULL' },
  { name: 'title', definition: 'TEXT NOT NULL' },
  { name: 'body', definition: "TEXT NOT NULL DEFAULT ''" },
  { name: 'summary', definition: "TEXT NOT NULL DEFAULT ''" },
  { name: 'payload', definition: "TEXT NOT NULL DEFAULT '{}'" },
  { name: 'snapshot_metadata', definition: "TEXT NOT NULL DEFAULT '{}'" },
  { name: 'snapshot_text', definition: 'TEXT' },
  { name: 'diff_text', definition: 'TEXT' },
  { name: 'object_key', definition: 'TEXT' },
  { name: 'baseline_strategy', definition: 'TEXT' },
  { name: 'wake_on_delivery', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'query_scope', definition: "TEXT NOT NULL DEFAULT '{}'" },
  { name: 'tags', definition: "TEXT NOT NULL DEFAULT '[]'" },
  { name: 'created_at', definition: 'INTEGER NOT NULL' },
  // Where an event completed from the retry outbox was admitted in the
  // materialization order; NULL on every other event (002 §2).
  { name: 'admission_sequence', definition: 'INTEGER' },
];

/** `monitor_snapshots` as a fresh database creates it (002 §15). */
const MONITOR_SNAPSHOT_COLUMNS: readonly ColumnDefinition[] = [
  { name: 'sequence', definition: 'INTEGER PRIMARY KEY AUTOINCREMENT' },
  { name: 'id', definition: 'TEXT NOT NULL UNIQUE' },
  { name: 'workspace_path', definition: 'TEXT' },
  { name: 'monitor_id', definition: 'TEXT NOT NULL' },
  { name: 'object_key', definition: 'TEXT NOT NULL' },
  { name: 'event_id', definition: 'TEXT NOT NULL' },
  { name: 'content', definition: 'TEXT NOT NULL' },
  { name: 'created_at', definition: 'INTEGER NOT NULL' },
];

/** Quote a SQLite identifier so any stored name, including quotes, round-trips. */
function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Render `CREATE TABLE` for one of this module's column lists. */
function createTableSql(
  table: string,
  columns: readonly ColumnDefinition[],
  options: { ifNotExists?: boolean } = {},
): string {
  const body = columns
    .map((column) => `${quoteIdentifier(column.name)} ${column.definition}`)
    .join(',\n  ');
  const guard = options.ifNotExists === true ? 'IF NOT EXISTS ' : '';
  return `CREATE TABLE ${guard}${table} (\n  ${body}\n)`;
}

/**
 * A schema migration found a row or column it cannot carry into the current
 * layout. Thrown inside the schema-build immediate transaction, so the database
 * is left exactly as it was; the message names the table, and the column when
 * one is identifiable, so an operator can repair that data and reopen. Not re-exported from the package
 * entry point: callers see it as an `Error` thrown by `createDb`.
 *
 * @internal
 */
export class SchemaMigrationError extends Error {
  /** The table whose rebuild stopped. */
  readonly table: string;
  /** The column that stopped it; absent for a table-level constraint that names none. */
  readonly column: string | undefined;

  constructor(
    table: string,
    column: string | undefined,
    reason: string,
    options?: { cause?: unknown; remedy?: string },
  ) {
    const subject =
      column === undefined ? '' : `column ${quoteIdentifier(column)} `;
    super(
      `Cannot migrate ${table} to the current schema: ${subject}${reason}. ` +
        (options?.remedy === undefined ? '' : `${options.remedy} `) +
        'The database was left unchanged.',
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'SchemaMigrationError';
    this.table = table;
    this.column = column;
  }
}

/**
 * A live column as `PRAGMA table_xinfo` reports it. `hidden` is 0 for an
 * ordinary column, 2 or 3 for a generated one (virtual or stored).
 */
interface LiveColumn {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  /** 1-based position within the PRIMARY KEY, or 0 when not part of it. */
  pk: number;
  hidden: number;
}

/**
 * What an operator can do about a constraint the rebuild cannot recreate.
 * SQLite has no `ALTER TABLE ... DROP CONSTRAINT`, so removal means a manual
 * table rebuild or a restore.
 */
const UNREPRODUCIBLE_CONSTRAINT_REMEDY =
  'SQLite cannot drop a column or table constraint in place; rebuild the table by hand without it ' +
  '(or restore the database), and the open will then proceed.';

/**
 * Blank out string literals, quoted identifiers and SQL comments so keyword
 * scans cannot match inside them. Comments are consumed in the same pass as
 * quotes, so a quote inside a comment never pairs with a later one; SQLite keeps
 * comments in the stored `CREATE TABLE` text. An unterminated block comment
 * runs to the end of the text, as SQLite reads it.
 */
function blankQuoted(sqlText: string): string {
  return sqlText.replace(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
    (m) => ' '.repeat(m.length),
  );
}

/**
 * Refuse a live table whose constraints the rebuild cannot recreate, rather
 * than silently loosen them (spec 002 §5.2). A uniqueness guarantee that
 * quietly disappears lets duplicates in afterwards, so it is a data-integrity
 * change, not a cosmetic one.
 *
 * Reproduced: the current definitions of the columns the current schema owns
 * (including `id` uniqueness, which also covers a released `id TEXT PRIMARY
 * KEY`), and every explicit `CREATE INDEX` / `CREATE UNIQUE INDEX`.
 * Refused: any other UNIQUE or PRIMARY KEY constraint (inline on a carried
 * column or table-level, which SQLite backs with an automatic index), and any
 * CHECK constraint, inline or table-level, a STRICT table, any REFERENCES clause (the current
 * connection enforces foreign keys, so a carried one would reject rows the
 * rebuilt table admits), and a rowid-alias PRIMARY KEY on any column other than
 * `id` (it has no automatic index to detect). Tolerated losses are collation
 * and the NOT NULL of a carried column without a default; see
 * {@link rebuildWithMaterializationOrder}.
 */
function refuseUnreproducibleConstraints(
  sqlite: BetterSQLiteClient,
  table: string,
  live: readonly LiveColumn[],
  currentNames: ReadonlySet<string>,
): void {
  // The rebuilt table is not STRICT, so it would admit values the live one rejects.
  const [listed] = sqlite.pragma(`table_list(${table})`) as {
    strict: number;
  }[];
  if (listed?.strict === 1) {
    throw new SchemaMigrationError(
      table,
      undefined,
      'the table is STRICT, and the rebuild cannot reproduce that',
      { remedy: UNREPRODUCIBLE_CONSTRAINT_REMEDY },
    );
  }
  const rowidAlias = live.find(
    (column) => column.pk > 0 && column.name.toLowerCase() !== 'id',
  );
  if (rowidAlias) {
    throw new SchemaMigrationError(
      table,
      rowidAlias.name,
      'is covered by a UNIQUE or PRIMARY KEY constraint the rebuild cannot reproduce',
      { remedy: UNREPRODUCIBLE_CONSTRAINT_REMEDY },
    );
  }
  const references = sqlite.pragma(`foreign_key_list(${table})`) as {
    from: string;
  }[];
  if (references[0] !== undefined) {
    throw new SchemaMigrationError(
      table,
      references[0].from,
      'is covered by a REFERENCES constraint the rebuild cannot reproduce',
      { remedy: UNREPRODUCIBLE_CONSTRAINT_REMEDY },
    );
  }
  const indexes = sqlite.pragma(`index_list(${table})`) as {
    name: string;
    origin: string;
  }[];
  for (const index of indexes) {
    if (index.origin !== 'u' && index.origin !== 'pk') continue;
    const members = (
      sqlite.pragma(`index_info(${quoteIdentifier(index.name)})`) as {
        name: string | null;
      }[]
    ).flatMap((member) => (member.name === null ? [] : [member.name]));
    // The current schema declares `id` UNIQUE, so a lone `id` key is recreated.
    if (members.length === 1 && members[0]?.toLowerCase() === 'id') continue;
    const culprit =
      members.find((name) => !currentNames.has(name.toLowerCase())) ??
      members[0];
    if (culprit !== undefined) {
      throw new SchemaMigrationError(
        table,
        culprit,
        'is covered by a UNIQUE or PRIMARY KEY constraint the rebuild cannot reproduce',
        { remedy: UNREPRODUCIBLE_CONSTRAINT_REMEDY },
      );
    }
  }

  const row = sqlite
    .prepare<
      [string],
      { sql: string | null }
    >(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
  const text = blankQuoted(row?.sql ?? '');
  const check = /\bCHECK\s*\(/i.exec(text);
  if (check) {
    // Read the balanced expression to name a column it mentions.
    let depth = 0;
    let end = check.index + check[0].length - 1;
    for (; end < text.length; end += 1) {
      if (text[end] === '(') depth += 1;
      else if (text[end] === ')' && --depth === 0) break;
    }
    const expression = text.slice(check.index, end + 1);
    const mentioned = live.find((column) =>
      new RegExp(`\\b${column.name.replace(/[^\w]/g, '.')}\\b`, 'i').test(
        expression,
      ),
    );
    throw new SchemaMigrationError(
      table,
      mentioned?.name,
      mentioned === undefined
        ? 'the table has a table-level CHECK constraint the rebuild cannot reproduce'
        : 'is covered by a CHECK constraint the rebuild cannot reproduce',
      { remedy: UNREPRODUCIBLE_CONSTRAINT_REMEDY },
    );
  }
}

/**
 * Rebuild a table written before the private `sequence` order key existed, so
 * it gains that key while keeping everything it holds (spec 002 §5.2).
 *
 * The target layout is derived from the live table, not a fixed column list:
 *
 * - Columns the current schema defines take their current definitions; one the
 *   old table lacks takes its default.
 * - Every other column is carried across with its declared type and default,
 *   and its values. This covers columns a released version later stopped
 *   creating (0.0.1–0.3.0's `monitor_events.event_kind`), columns later changes
 *   add in place, and columns an operator added. A carried column keeps NOT NULL
 *   only when it has a default: the current writer never names it, so a NOT NULL
 *   without a default would reject every new row. So a carried column's
 *   collation, and its NOT NULL when it has no default, are not reproduced: the
 *   rebuilt column admits NULL where the old one did not. CHECK and REFERENCES
 *   clauses and STRICT tables are refused rather than dropped, since dropping
 *   any of them changes which rows the table admits.
 * - Because every column survives, every explicit index (and every trigger the
 *   coordinator restores) still resolves. All are recreated from their exact
 *   stored SQL; none is dropped. Automatic indexes behind UNIQUE and PRIMARY KEY
 *   constraints are not explicit indexes and are not recreated, so the rebuild
 *   refuses a table that has one other than the lone `id` key (see
 *   {@link refuseUnreproducibleConstraints}), as it does any CHECK or REFERENCES
 *   constraint and a STRICT table.
 *
 * A row, column or constraint that cannot be carried stops the migration with a
 * {@link SchemaMigrationError} naming the table, and the column when one is
 * identifiable: a generated column (its expression is not recoverable from table
 * metadata), a UNIQUE/PRIMARY KEY, CHECK or REFERENCES constraint the rebuild
 * cannot recreate, a STRICT table, or a retained row holding
 * NULL in a column the current schema requires, with or without a default (a
 * released `id TEXT PRIMARY KEY` admits NULL). The caller's immediate transaction then
 * rolls the database back to its original schema and data.
 *
 * Retained rows take positions in current hidden rowid order. That orders the
 * retained legacy bootstrap only; chronology lost earlier is not reconstructible.
 * SQLite allocates later positions atomically, preserves them across
 * VACUUM/reopen and does not reuse committed deleted positions. The repository's
 * event relationships are logical IDs, not SQLite foreign keys.
 */
function rebuildWithMaterializationOrder(
  sqlite: BetterSQLiteClient,
  table: 'monitor_events' | 'monitor_snapshots',
  columns: readonly ColumnDefinition[],
): void {
  if (tableHasColumn(sqlite, table, 'sequence')) return;

  const live = sqlite.pragma(`table_xinfo(${table})`) as LiveColumn[];
  // SQLite column names compare case-insensitively.
  const liveNames = new Set(live.map((column) => column.name.toLowerCase()));
  const currentNames = new Set(
    columns.map((column) => column.name.toLowerCase()),
  );

  const generated = live.find((column) => column.hidden !== 0);
  if (generated) {
    throw new SchemaMigrationError(
      table,
      generated.name,
      'is a generated column, and its expression cannot be carried across the rebuild',
    );
  }
  refuseUnreproducibleConstraints(sqlite, table, live, currentNames);
  // A required current column must hold a value in every retained row: either
  // the old table has it and no row holds NULL, or the old table has no rows.
  for (const column of columns) {
    if (column.name === 'sequence' || !/\bNOT NULL\b/.test(column.definition)) {
      continue;
    }
    // An explicit NULL is rejected even by a NOT NULL column that has a default.
    // A column the old table lacks takes its default, so it only needs a check
    // when it has none.
    const inLive = liveNames.has(column.name.toLowerCase());
    if (!inLive && /\bDEFAULT\b/.test(column.definition)) continue;
    const condition = inLive ? `${quoteIdentifier(column.name)} IS NULL` : '1';
    const missing = sqlite
      .prepare(`SELECT 1 FROM ${table} WHERE ${condition} LIMIT 1`)
      .get();
    if (missing !== undefined) {
      throw new SchemaMigrationError(
        table,
        column.name,
        'has no value in a retained row, and the current schema requires one',
      );
    }
  }

  const carried: ColumnDefinition[] = live
    .filter((column) => !currentNames.has(column.name.toLowerCase()))
    .map((column) => {
      const constraint =
        column.dflt_value === null
          ? ''
          : // table_xinfo reports the default without its outer parentheses, so
            // restore them: that form is valid for literals and expressions alike.
            // The newline keeps a trailing line comment from swallowing the
            // closing parenthesis; table_xinfo drops it.
            `${column.notnull !== 0 ? ' NOT NULL' : ''} DEFAULT (${column.dflt_value}\n)`;
      return {
        name: column.name,
        definition: `${column.type}${constraint}`,
      };
    });
  const copied = live.map((column) => quoteIdentifier(column.name)).join(', ');
  const indexes = sqlite
    .prepare<[string], { name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master
       WHERE tbl_name = ? AND type = 'index' AND sql IS NOT NULL
       ORDER BY name`,
    )
    .all(table);

  const ordered = `${table}_ordered`;
  sqlite.exec(createTableSql(ordered, [...columns, ...carried]));
  sqlite.exec(`
    INSERT INTO ${ordered} (${copied})
      SELECT ${copied} FROM ${table} ORDER BY rowid;
    DROP TABLE ${table};
    ALTER TABLE ${ordered} RENAME TO ${table};
  `);
  for (const index of indexes) sqlite.exec(index.sql);
}

/**
 * Give retained events a SQLite-owned materialization order (the equal-time
 * tie-break, 002 §1.1.7) while preserving event identities and their
 * projection/snapshot/cursor references. Runs under the schema-build immediate
 * transaction, after older additive event-column migrations; no event payload
 * or observed time is rewritten. The coordinator suspends triggers across both
 * rebuilds; see {@link rebuildWithMaterializationOrder} for the column, index
 * and failure policy.
 */
function migrateEventMaterializationOrder(sqlite: BetterSQLiteClient): void {
  rebuildWithMaterializationOrder(
    sqlite,
    'monitor_events',
    MONITOR_EVENT_COLUMNS,
  );
}

/**
 * Give retained snapshots a SQLite-owned materialization order without changing
 * their public identities or artifacts (002 §5.2). The schema-build immediate
 * transaction owns this rebuild, so concurrent openers cannot see a partially
 * copied table. Rolled-back allocations may be reused because no committed
 * snapshot ever acquired them. The coordinator restores triggers only after both
 * table names are valid; see {@link rebuildWithMaterializationOrder} for the
 * column, index and failure policy.
 */
function migrateSnapshotMaterializationOrder(sqlite: BetterSQLiteClient): void {
  rebuildWithMaterializationOrder(
    sqlite,
    'monitor_snapshots',
    MONITOR_SNAPSHOT_COLUMNS,
  );
}

/**
 * Rebuild `monitor_state` under the `(monitor_id, workspace_path)` key
 * (issue #345 / #307).
 *
 * A table created before workspace namespacing keyed rows by `monitor_id` alone,
 * so SQLite cannot add the surrogate `id` PK the scoped schema needs without a
 * table rebuild. The rebuild is NOT a blanket drop: legacy rows' durable
 * `notify_state` batches are salvaged and re-inserted, attributed to their
 * workspace (see {@link reinsertLegacyMonitorState}). Only `source_state` is
 * reset. Runs inside {@link buildSchema}'s immediate transaction.
 */
function migrateMonitorStateToWorkspaceScope(
  db: InternalRuntimeDb,
  sqlite: BetterSQLiteClient,
): void {
  // Read every legacy row BEFORE any drop so nothing durable is lost. A legacy
  // table is one that exists but lacks the `workspace_path` column.
  const legacyRows =
    tableExists(sqlite, 'monitor_state') &&
    !tableHasColumn(sqlite, 'monitor_state', 'workspace_path')
      ? (sqlite
          .prepare(
            `SELECT monitor_id, last_observation_at, notify_state, updated_at
               FROM monitor_state`,
          )
          .all() as LegacyMonitorStateRow[])
      : null;

  if (legacyRows) {
    sqlite.exec('DROP TABLE monitor_state');
  }

  db.run(sql`
    CREATE TABLE IF NOT EXISTS monitor_state (
      id TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      workspace_path TEXT,
      last_observation_at INTEGER,
      last_fingerprint TEXT,
      source_state TEXT NOT NULL DEFAULT '{}',
      notify_state TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL
    )
  `);

  // Unique on the workspace-scoped state key. SQLite treats NULLs as DISTINCT in
  // a UNIQUE index, which would let duplicate rows accumulate for global
  // (NULL-workspace) monitors; `COALESCE(workspace_path, '')` collapses the NULL
  // case so each `(monitor_id, workspace)` scope holds exactly one row. Mirrors
  // `session_object_cursor` (issue #345 / #307).
  db.run(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_monitor_state_key
      ON monitor_state (monitor_id, COALESCE(workspace_path, ''))
  `);

  if (legacyRows) {
    reinsertLegacyMonitorState(sqlite, legacyRows);
  }
}

/**
 * Re-insert legacy `monitor_state` rows into the workspace-scoped table.
 *
 * `source_state` is RESET (`{}`): a pre-namespacing row keyed by `monitor_id`
 * alone cannot have its source-plugin change-detection baseline safely
 * attributed to one workspace (several workspaces sharing one global DB
 * clobbered each other on that id), so every monitor re-baselines cleanly on its
 * first post-upgrade tick — no spurious created/deleted/descoped events.
 *
 * The durable `notify_state` batch is NOT diagnostic and is NOT dropped:
 * `pendingDebounce`/`pendingRollup` hold ALREADY-DETECTED observations the
 * runtime MUST redeliver after a restart (002 §4.4, issue #109); dropping them
 * is silent, permanent event loss (the next tick re-baselines and never
 * re-detects those changes). Each batched observation carries its monitor's
 * `filePath`, from which its workspace is derived, so a batch is split across
 * correctly-scoped rows and hydrated by the next tick of each workspace. A row
 * with no pending batch is simply not re-inserted — there is nothing durable to
 * preserve, and the empty state re-baselines identically.
 */
function reinsertLegacyMonitorState(
  sqlite: BetterSQLiteClient,
  legacyRows: LegacyMonitorStateRow[],
): void {
  const insert = sqlite.prepare(
    `INSERT INTO monitor_state
       (id, monitor_id, workspace_path, last_observation_at,
        last_fingerprint, source_state, notify_state, updated_at)
     VALUES (?, ?, ?, ?, NULL, '{}', ?, ?)`,
  );
  for (const row of legacyRows) {
    for (const [workspacePath, notifyState] of partitionNotifyStateByWorkspace(
      row.notify_state,
    )) {
      insert.run(
        ulid(),
        row.monitor_id,
        workspacePath,
        row.last_observation_at,
        JSON.stringify(notifyState),
        row.updated_at,
      );
    }
  }
}

/** A durable notify batch (subset of `NotifyRuntimeState`) after partitioning. */
interface PartitionedNotifyState {
  suppressedUntil?: string;
  rollupLastFiredMinute?: number;
  pendingDebounce?: { observations: unknown[]; dueAt: string };
  pendingRollup?: { observations: unknown[] };
}

/**
 * Split one legacy row's persisted `notify_state` into per-workspace batches.
 * Returns a map keyed by the workspace each pending observation belongs to
 * (`null` = the global/underivable scope). A row whose batch is empty yields an
 * empty map (nothing to preserve). Row-level guards (`suppressedUntil`,
 * `rollupLastFiredMinute`) are conservatively copied onto every resulting scope.
 */
function partitionNotifyStateByWorkspace(
  raw: string,
): Map<string | null, PartitionedNotifyState> {
  const result = new Map<string | null, PartitionedNotifyState>();
  const parsed = asRecord(safeJsonParse(raw));
  if (!parsed) return result;

  const debounce = asRecord(parsed['pendingDebounce']);
  const rollup = asRecord(parsed['pendingRollup']);
  const debounceObs = debounce ? asArray(debounce['observations']) : [];
  const rollupObs = rollup ? asArray(rollup['observations']) : [];
  if (debounceObs.length === 0 && rollupObs.length === 0) return result;

  const dueAt =
    debounce && typeof debounce['dueAt'] === 'string'
      ? debounce['dueAt']
      : new Date(0).toISOString();
  const suppressedUntil =
    typeof parsed['suppressedUntil'] === 'string'
      ? parsed['suppressedUntil']
      : undefined;
  const rollupLastFiredMinute =
    typeof parsed['rollupLastFiredMinute'] === 'number'
      ? parsed['rollupLastFiredMinute']
      : undefined;

  const scopeFor = (ws: string | null): PartitionedNotifyState => {
    let bucket = result.get(ws);
    if (!bucket) {
      bucket = {};
      if (suppressedUntil !== undefined)
        bucket.suppressedUntil = suppressedUntil;
      if (rollupLastFiredMinute !== undefined) {
        bucket.rollupLastFiredMinute = rollupLastFiredMinute;
      }
      result.set(ws, bucket);
    }
    return bucket;
  };

  for (const observation of debounceObs) {
    const bucket = scopeFor(workspaceOfObservation(observation));
    (bucket.pendingDebounce ??= { observations: [], dueAt }).observations.push(
      observation,
    );
  }
  for (const observation of rollupObs) {
    const bucket = scopeFor(workspaceOfObservation(observation));
    (bucket.pendingRollup ??= { observations: [] }).observations.push(
      observation,
    );
  }
  return result;
}

/** The workspace a persisted observation envelope belongs to, via its monitor's `filePath`. */
function workspaceOfObservation(observation: unknown): string | null {
  const record = asRecord(observation);
  const monitor = record ? asRecord(record['monitor']) : null;
  const filePath =
    monitor && typeof monitor['filePath'] === 'string'
      ? monitor['filePath']
      : null;
  return filePath ? workspaceForMonitorFilePath(filePath) : null;
}

/**
 * Derive the workspace root a monitor belongs to from its `MONITOR.md` path.
 * Project monitors live under `<root>/.claude/monitors/...` (or `.codex`), so the
 * workspace is the parent of the nearest `.claude`/`.codex` ancestor — the same
 * root the daemon's tick loop threads as its `workspacePath`. Falls back to the
 * file's directory when no config dir is present. Mirrors the CLI's
 * `configRootForMonitorFile`; kept local so this core migration takes no CLI dep.
 */
function workspaceForMonitorFilePath(filePath: string): string | null {
  if (filePath.length === 0) return null;
  const resolved = path.resolve(filePath);
  const segments = resolved.split(path.sep);
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (segment === '.claude' || segment === '.codex') {
      if (index <= 0) return null;
      return path.dirname(segments.slice(0, index + 1).join(path.sep));
    }
  }
  return path.dirname(resolved);
}

/** Parse JSON, returning `undefined` (not throwing) on malformed input. */
function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** Narrow to a plain string-keyed record (rejects arrays and null). */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Narrow to an array, or `[]` for any non-array. */
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
