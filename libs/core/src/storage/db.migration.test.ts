/**
 * Database migration contracts, including dependency-safe materialization table
 * rebuilds that preserve retained triggers, rows and logical references.
 *
 * Workspace-namespacing coverage for `monitor_state` and
 * `observation_history` (issue #345 / #307).
 *
 * A database created before this change keyed `monitor_state` by `monitor_id`
 * alone (its PRIMARY KEY, no `workspace_path` column) and had no `workspace_path`
 * on `observation_history`. `createDb` must migrate such a database forward:
 *
 *  - rebuild `monitor_state` with the surrogate `id` PK +
 *    `(monitor_id, COALESCE(workspace_path, ''))` UNIQUE index so two workspaces
 *    can hold independent state for the same id. `source_state` is reset (it
 *    cannot be safely attributed to a workspace), but each row's DURABLE
 *    `notify_state` batch (`pendingDebounce`/`pendingRollup` — already-detected
 *    observations the runtime MUST redeliver, 002 §4.4 / issue #109) is salvaged
 *    and re-inserted, attributed to the workspace derived from each observation's
 *    monitor `filePath`. Dropping such a batch would be silent, permanent event
 *    loss (the next tick re-baselines and never re-detects those changes);
 *  - add the nullable `workspace_path` column to `observation_history`.
 *
 * @see ../runtime/store.ts (getMonitorState/setMonitorState keying)
 * @see docs/specs/002-runtime-delivery.md §3 (Persisted Monitor State), §4.4
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from './db.js';
import {
  recordedMigrationVersions,
  restoreUnversionedDatabase,
  restoreVersionFourDatabase,
  restoreVersionOneDatabase,
  restoreVersionThreeDatabase,
  restoreVersionTenDatabase,
  restoreVersionTwoDatabase,
} from './fixtures/unversioned-database.js';
import { RuntimeStore } from '../runtime/store.js';
import { completeMaterializationRetry } from '../runtime/retry-fixture.test-support.js';

const tempRoots: string[] = [];
/** Native migration handles remain owned even when createDb throws before returning. */
const migrationClients = new Set<Database.Database>();

function tempDbPath(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'agentmon-migrate-'));
  tempRoots.push(root);
  return path.join(root, 'inbox.db');
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const client of migrationClients) {
    if (client.open) client.close();
  }
  migrationClients.clear();
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Materialize a database with the PRE-namespacing schema: `monitor_state` keyed
 * by `monitor_id` alone, `observation_history` without `workspace_path`. Seeds
 * one legacy row in each so the migration's re-baseline is observable.
 */
function createLegacyDb(dbPath: string): void {
  const sqlite = new Database(dbPath);
  sqlite.exec(`
    CREATE TABLE monitor_state (
      monitor_id TEXT PRIMARY KEY,
      last_observation_at INTEGER,
      last_fingerprint TEXT,
      source_state TEXT NOT NULL DEFAULT '{}',
      notify_state TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE observation_history (
      id TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      source_name TEXT NOT NULL,
      observation_data TEXT NOT NULL DEFAULT '{}',
      result TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  sqlite
    .prepare(
      `INSERT INTO monitor_state (monitor_id, source_state, notify_state, updated_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(
      'my-first-monitor',
      JSON.stringify({ fingerprints: { '/project1/example.ts': 'deadbeef' } }),
      '{}',
      Date.now(),
    );
  sqlite
    .prepare(
      `INSERT INTO observation_history (id, monitor_id, source_name, observation_data, result, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      'legacy-1',
      'my-first-monitor',
      'file-fingerprint',
      '{}',
      'triggered',
      Date.now(),
    );
  sqlite.close();
}

function columnNames(dbPath: string, table: string): string[] {
  const sqlite = new Database(dbPath, { readonly: true });
  try {
    const cols = sqlite.pragma(`table_info(${table})`) as { name: string }[];
    return cols.map((c) => c.name);
  } finally {
    sqlite.close();
  }
}

/** Fixed timestamp for legacy seed rows (never `Date.now()` in test data). */
const LEGACY_UPDATED_AT = new Date('2026-01-01T00:00:00.000Z').getTime();

/** Legacy (pre-namespacing) `monitor_state` DDL: keyed by `monitor_id` alone. */
const LEGACY_MONITOR_STATE_DDL = `
  CREATE TABLE monitor_state (
    monitor_id TEXT PRIMARY KEY,
    last_observation_at INTEGER,
    last_fingerprint TEXT,
    source_state TEXT NOT NULL DEFAULT '{}',
    notify_state TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL
  );
`;

/**
 * A persisted `StoredObservationEnvelope` as it lived inside a legacy row's
 * `notify_state` batch: the migration attributes each observation to a workspace
 * via its monitor's `filePath` (`<root>/.claude/monitors/<id>/MONITOR.md`).
 */
function legacyEnvelope(
  workspaceRoot: string,
  objectKey: string,
): Record<string, unknown> {
  return {
    monitor: {
      id: 'my-first-monitor',
      displayName: 'My monitor',
      frontmatter: { watch: { type: 'file-fingerprint' }, urgency: 'normal' },
      instructions: 'Handle it.',
      filePath: path.join(
        workspaceRoot,
        '.claude',
        'monitors',
        'my-first-monitor',
        'MONITOR.md',
      ),
    },
    observation: { title: `change ${objectKey}`, objectKey },
    observedAt: '2026-01-01T00:00:00.000Z',
    effectiveUrgency: 'normal',
  };
}

/**
 * Materialize a legacy database seeded with the given `monitor_state` rows
 * (keyed by `monitor_id` alone). Each row's `sourceState`/`notifyState` are
 * JSON-serialized exactly as the pre-namespacing runtime persisted them.
 */
function seedLegacyMonitorState(
  dbPath: string,
  rows: {
    monitorId: string;
    sourceState?: unknown;
    notifyState: unknown;
  }[],
): void {
  const sqlite = new Database(dbPath);
  sqlite.exec(LEGACY_MONITOR_STATE_DDL);
  const insert = sqlite.prepare(
    `INSERT INTO monitor_state (monitor_id, source_state, notify_state, updated_at)
     VALUES (?, ?, ?, ?)`,
  );
  for (const row of rows) {
    insert.run(
      row.monitorId,
      JSON.stringify(row.sourceState ?? {}),
      JSON.stringify(row.notifyState),
      LEGACY_UPDATED_AT,
    );
  }
  sqlite.close();
}

/** The observation object-keys held in a scope's persisted rollup batch. */
function rollupObjectKeys(
  store: RuntimeStore,
  monitorId: string,
  workspacePath: string | null,
): string[] {
  const notifyState = store.getMonitorState(monitorId, workspacePath)
    .notifyState as {
    pendingRollup?: {
      observations?: { observation?: { objectKey?: string } }[];
    };
  };
  return (notifyState.pendingRollup?.observations ?? []).map(
    (envelope) => envelope.observation?.objectKey ?? '',
  );
}

describe('monitor_state / observation_history workspace migration (#345 / #307)', () => {
  it('adds workspace_path columns to a legacy database on open', () => {
    const dbPath = tempDbPath();
    createLegacyDb(dbPath);

    createDb(dbPath);

    expect(columnNames(dbPath, 'monitor_state')).toEqual(
      expect.arrayContaining(['id', 'monitor_id', 'workspace_path']),
    );
    expect(columnNames(dbPath, 'observation_history')).toContain(
      'workspace_path',
    );
  });

  it('re-baselines legacy monitor_state (drops unattributable rows) so no workspace inherits it', () => {
    const dbPath = tempDbPath();
    createLegacyDb(dbPath);

    const store = new RuntimeStore(createDb(dbPath));

    // The legacy row keyed by monitor_id alone is gone: neither a concrete
    // workspace nor the global scope inherits the old fingerprints. Every
    // workspace therefore re-baselines cleanly on its first post-upgrade tick.
    expect(
      store.getMonitorState('my-first-monitor', '/project2').sourceState,
    ).toBeUndefined();
    expect(
      store.getMonitorState('my-first-monitor', null).sourceState,
    ).toBeUndefined();
  });

  it('keeps two workspaces independent for the same monitor id after migration', () => {
    const dbPath = tempDbPath();
    createLegacyDb(dbPath);
    const store = new RuntimeStore(createDb(dbPath));

    store.setMonitorState('my-first-monitor', '/project1', {
      sourceState: { fingerprints: { '/project1/a.ts': 'aaa' } },
      notifyState: {},
      lastObservationAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    store.setMonitorState('my-first-monitor', '/project2', {
      sourceState: { fingerprints: { '/project2/b.ts': 'bbb' } },
      notifyState: {},
      lastObservationAt: new Date('2026-01-02T00:00:00.000Z'),
    });

    // Same monitor id, two workspaces, one shared DB → two independent rows.
    expect(
      store.getMonitorState('my-first-monitor', '/project1').sourceState,
    ).toEqual({ fingerprints: { '/project1/a.ts': 'aaa' } });
    expect(
      store.getMonitorState('my-first-monitor', '/project2').sourceState,
    ).toEqual({ fingerprints: { '/project2/b.ts': 'bbb' } });
  });

  it('preserves a non-empty pendingRollup batch across the migration, attributed to its workspace, with source_state reset', () => {
    // A legacy row holding an ALREADY-DETECTED rollup batch (002 §4.4 / #109).
    // Dropping it would be silent, permanent event loss: the batch is redelivered
    // on the next window opening, so the migration MUST carry it forward.
    const workspaceRoot = path.join('/', 'projects', 'alpha');
    const dbPath = tempDbPath();
    seedLegacyMonitorState(dbPath, [
      {
        monitorId: 'my-first-monitor',
        // source_state that MUST be reset (unattributable across workspaces).
        sourceState: { fingerprints: { '/projects/alpha/x.ts': 'deadbeef' } },
        notifyState: {
          pendingRollup: {
            observations: [
              legacyEnvelope(workspaceRoot, '/projects/alpha/x.ts'),
              legacyEnvelope(workspaceRoot, '/projects/alpha/y.ts'),
            ],
          },
        },
      },
    ]);

    const store = new RuntimeStore(createDb(dbPath));
    const migrated = store.getMonitorState('my-first-monitor', workspaceRoot);

    // The rollup batch survived, scoped to the workspace derived from each
    // observation's monitor filePath — and holds exactly its two observations.
    expect(rollupObjectKeys(store, 'my-first-monitor', workspaceRoot)).toEqual([
      '/projects/alpha/x.ts',
      '/projects/alpha/y.ts',
    ]);
    // source_state is reset to empty (clean re-baseline): the seeded
    // `deadbeef` fingerprint is gone, so no workspace inherits it.
    expect(migrated.sourceState).toEqual({});
    // The batch is NOT stranded under the global (NULL) scope no tick reads.
    expect(store.getMonitorState('my-first-monitor', null).notifyState).toEqual(
      {},
    );
  });

  it('preserves a non-empty pendingDebounce batch (with its dueAt) across the migration', () => {
    const workspaceRoot = path.join('/', 'projects', 'beta');
    const dueAt = '2026-02-02T00:00:00.000Z';
    const dbPath = tempDbPath();
    seedLegacyMonitorState(dbPath, [
      {
        monitorId: 'my-first-monitor',
        notifyState: {
          pendingDebounce: {
            dueAt,
            observations: [
              legacyEnvelope(workspaceRoot, '/projects/beta/z.ts'),
            ],
          },
        },
      },
    ]);

    const store = new RuntimeStore(createDb(dbPath));
    const debounce = (
      store.getMonitorState('my-first-monitor', workspaceRoot).notifyState as {
        pendingDebounce?: {
          dueAt?: string;
          observations?: { observation?: { objectKey?: string } }[];
        };
      }
    ).pendingDebounce;

    expect(debounce?.dueAt).toBe(dueAt);
    expect(
      (debounce?.observations ?? []).map((e) => e.observation?.objectKey),
    ).toEqual(['/projects/beta/z.ts']);
  });

  it('splits a legacy batch spanning two workspaces into correctly-scoped rows (no cross-workspace mixing)', () => {
    // The collision case #345 tracks: one legacy row (keyed by monitor_id alone)
    // whose batch mixes observations from two different workspaces. Each must
    // land in its OWN scoped row, never the other's.
    const alpha = path.join('/', 'projects', 'alpha');
    const beta = path.join('/', 'projects', 'beta');
    const dbPath = tempDbPath();
    seedLegacyMonitorState(dbPath, [
      {
        monitorId: 'my-first-monitor',
        notifyState: {
          pendingRollup: {
            observations: [
              legacyEnvelope(alpha, '/projects/alpha/a.ts'),
              legacyEnvelope(beta, '/projects/beta/b.ts'),
              legacyEnvelope(alpha, '/projects/alpha/c.ts'),
            ],
          },
        },
      },
    ]);

    const store = new RuntimeStore(createDb(dbPath));

    expect(rollupObjectKeys(store, 'my-first-monitor', alpha)).toEqual([
      '/projects/alpha/a.ts',
      '/projects/alpha/c.ts',
    ]);
    expect(rollupObjectKeys(store, 'my-first-monitor', beta)).toEqual([
      '/projects/beta/b.ts',
    ]);
  });

  it('is idempotent: re-running the migration on an already-migrated DB neither errors nor loses the batch', () => {
    const workspaceRoot = path.join('/', 'projects', 'gamma');
    const dbPath = tempDbPath();
    seedLegacyMonitorState(dbPath, [
      {
        monitorId: 'my-first-monitor',
        notifyState: {
          pendingRollup: {
            observations: [
              legacyEnvelope(workspaceRoot, '/projects/gamma/g.ts'),
            ],
          },
        },
      },
    ]);

    // The first open upgrades the store. The second uses the committed schema.
    createDb(dbPath);
    const store = new RuntimeStore(createDb(dbPath));

    expect(columnNames(dbPath, 'monitor_state')).toEqual(
      expect.arrayContaining(['id', 'monitor_id', 'workspace_path']),
    );
    // The preserved batch was not dropped or duplicated by the second open.
    expect(rollupObjectKeys(store, 'my-first-monitor', workspaceRoot)).toEqual([
      '/projects/gamma/g.ts',
    ]);
  });
});

/** Public identities and reference targets belong to retained input, not migration output. */
const retainedEventId = '01M6BFP5G00000000000000001';
const retainedSnapshotId = '01M6BFP5G00000000000000002';
const retainedSessionId = '01M6BFP5G00000000000000003';
const probeEventId = '01M6BFP5G00000000000000004';
const probeSnapshotId = '01M6BFP5G00000000000000005';

/** Legacy table inputs omit only the private ordering key introduced by materialization migration. */
const legacyEventsDDL = `CREATE TABLE monitor_events (
  id TEXT PRIMARY KEY, workspace_path TEXT, monitor_id TEXT NOT NULL,
  source_name TEXT NOT NULL, urgency TEXT NOT NULL, title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '{}', snapshot_metadata TEXT NOT NULL DEFAULT '{}',
  snapshot_text TEXT, diff_text TEXT, object_key TEXT, baseline_strategy TEXT,
  query_scope TEXT NOT NULL DEFAULT '{}', tags TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
)`;

it('adds nullable acquisition time without rewriting earlier event rows', () => {
  const filename = tempDbPath();
  const raw = new Database(filename);
  // The immediately preceding event shape, without invoking the migration under test.
  raw.exec(`CREATE TABLE monitor_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    workspace_path TEXT, monitor_id TEXT NOT NULL, source_name TEXT NOT NULL,
    urgency TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL DEFAULT '{}',
    snapshot_metadata TEXT NOT NULL DEFAULT '{}', snapshot_text TEXT, diff_text TEXT,
    object_key TEXT, baseline_strategy TEXT, wake_on_delivery INTEGER NOT NULL DEFAULT 0,
    query_scope TEXT NOT NULL DEFAULT '{}', tags TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL, admission_sequence INTEGER, definition_fingerprint TEXT
  )`);
  raw
    .prepare(
      "INSERT INTO monitor_events (id, monitor_id, source_name, urgency, title, created_at) VALUES ('old', 'm', 's', 'high', 'old event', 1)",
    )
    .run();
  raw.close();
  for (const opening of [1, 2]) {
    const db = createDb(filename);
    const client = (db as unknown as { $client: Database.Database }).$client;
    migrationClients.add(client);
    expect(
      client
        .prepare(
          'SELECT id, title, created_at, acquired_at_ms FROM monitor_events WHERE id = ?',
        )
        .get('old'),
      `open ${opening}`,
    ).toEqual({
      id: 'old',
      title: 'old event',
      created_at: 1,
      acquired_at_ms: null,
    });
    expect(new RuntimeStore(db).listEvents()[0]).toMatchObject({
      id: 'old',
      createdAt: new Date(1000),
      acquiredAt: null,
    });
    client.close();
  }
});
const legacySnapshotsDDL = `CREATE TABLE monitor_snapshots (
  id TEXT PRIMARY KEY, workspace_path TEXT, monitor_id TEXT NOT NULL,
  object_key TEXT NOT NULL, event_id TEXT NOT NULL, content TEXT NOT NULL,
  created_at INTEGER NOT NULL
)`;

/** Native schema rows are input-preservation evidence, including exact stored SQL. */
interface IMigrationSchemaObject {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

/** Each relationship exercises a trigger that remains valid in the original durable schema. */
type TriggerDependency =
  | 'snapshots-events'
  | 'events-snapshots'
  | 'auxiliary-events'
  | 'auxiliary-snapshots';
interface ITriggerMigrationCase {
  name: string;
  legacy: 'both' | 'events' | 'snapshots' | 'neither';
  dependencies: readonly TriggerDependency[];
  quoted?: boolean;
}

/** SQL identifiers may contain quotes and punctuation; fixture names must retain their exact identity. */
function quoteMigrationIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Public RuntimeDb deliberately hides native access; only migration fixtures inspect SQLite directly. */
function migrationClient(dbPath: string): Database.Database {
  const client = (createDb(dbPath) as unknown as { $client: Database.Database })
    .$client;
  migrationClients.add(client);
  return client;
}

/** Restore version 1 while keeping the exact table shape used by the ledger baseline. */
function versionOneClient(dbPath: string): Database.Database {
  const client = migrationClient(dbPath);
  restoreVersionOneDatabase(client);
  return client;
}

describe('workspace schema ledger (002 §3.2)', () => {
  it('commits every migration on a fresh database and reopens without schema changes', () => {
    const filename = tempDbPath();
    const first = migrationClient(filename);
    expect(recordedMigrationVersions(first)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    const before = retainedMigrationState(first);
    expect(before.data['legacy_inbox_items']).toEqual([]);
    expect(before.data['inbox_items']).toEqual([]);
    expect(before.data['external_event_receipts']).toEqual([]);
    expect(before.data['external_object_sequences']).toEqual([]);
    const reopened = migrationClient(filename);
    expect(retainedMigrationState(reopened)).toEqual(before);
  });

  it('upgrades version 1 to the current schema with both the inbox archive and command journal', () => {
    const filename = tempDbPath();
    const journalTables = ['command_lives', 'command_pids', 'restart_sweeps'];
    const previous = versionOneClient(filename);
    previous.exec(`
      INSERT INTO inbox_items (id, monitor_id, urgency, title, created_at, updated_at)
      VALUES ('retained', 'm', 'normal', 'Inbox item', 300, 300);
    `);
    expect(recordedMigrationVersions(previous)).toEqual([1]);
    const before = retainedMigrationState(previous);
    expect(before.data['legacy_inbox_items']).toBeUndefined();
    for (const table of journalTables) {
      expect(before.data[table]).toBeUndefined();
    }
    previous.close();

    const migrated = migrationClient(filename);
    const after = retainedMigrationState(migrated);
    expect(recordedMigrationVersions(migrated)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(after.data['legacy_inbox_items']).toEqual(
      before.data['inbox_items'],
    );
    expect(after.data['inbox_items']).toEqual([]);
    for (const table of journalTables) {
      expect(after.data[table]).toEqual([]);
    }

    const stagedPath = tempDbPath();
    const archived = migrationClient(stagedPath);
    restoreVersionTwoDatabase(archived);
    expect(recordedMigrationVersions(archived)).toEqual([1, 2]);
    archived.close();
    const staged = migrationClient(stagedPath);
    expect(recordedMigrationVersions(staged)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(after.schema).toEqual(retainedMigrationState(staged).schema);
    expect(after.schema).toEqual(
      retainedMigrationState(migrationClient(tempDbPath())).schema,
    );
  });

  it.each(['empty', 'populated'])(
    'upgrades the %s inbox to the fresh schema and preserves runtime state',
    (inbox) => {
      const filename = tempDbPath();
      const previous = versionOneClient(filename);
      previous.exec(`
        INSERT INTO agent_sessions
          (id, adapter, host_session_id, agent_identity, hook_state_path, status,
           baseline_at, last_active_at, created_at, updated_at)
        VALUES ('s', 'claude-code', 'host', 'agent', 'hook.json', 'dormant',
                100, 100, 100, 100);
        INSERT INTO monitor_events (id, monitor_id, source_name, urgency, title, created_at)
        VALUES ('e', 'monitor', 'file-fingerprint', 'normal', 'Retained event', 200);
        INSERT INTO session_event_state (id, session_id, event_id, created_at, updated_at)
        VALUES ('p', 's', 'e', 200, 200);
        PRAGMA user_version = 41;
      `);
      if (inbox === 'populated') {
        previous.exec(`
          INSERT INTO inbox_items
            (id, session_id, monitor_id, state, urgency, title, body, snapshot, tags,
             created_at, updated_at, acked_at, completed_at)
          VALUES
            ('queued-id', NULL, 'monitor', 'queued', 'normal', 'Queued', 'To review',
             '{"revision":1}', '["review"]', 300, 300, NULL, NULL),
            ('acked-id', 's', 'monitor', 'acked', 'high', 'Acknowledged', 'Seen',
             '{"revision":2}', '["urgent"]', 301, 400, 400, NULL);
        `);
      }
      const before = retainedMigrationState(previous);
      const {
        inbox_items: legacyRows,
        agentmonitors_migrations: _ledger,
        ...runtimeRows
      } = before.data;
      previous.close();

      const migrated = migrationClient(filename);
      const actual = retainedMigrationState(migrated);
      const fresh = retainedMigrationState(migrationClient(tempDbPath()));
      expect(actual.schema).toEqual(fresh.schema);
      expect(withoutLaterMigrations(actual).data).toEqual({
        ...runtimeRows,
        agent_sessions: runtimeRows['agent_sessions']?.map((row) => ({
          ...row,
          registered_at: null,
          closed_at:
            row['status'] === 'dormant'
              ? Number(row['dormant_at'] ?? row['updated_at']) * 1000
              : null,
        })),
        agentmonitors_migrations: [
          { version: 1 },
          { version: 2 },
          { version: 3 },
          { version: 4 },
          { version: 5 },
          { version: 6 },
          { version: 7 },
          { version: 8 },
          { version: 9 },
          { version: 10 },
          { version: 11 },
          { version: 12 },
        ],
        inbox_items: [],
        legacy_inbox_items: legacyRows,
        command_lives: [],
        command_pids: [],
        restart_sweeps: [],
        external_event_receipts: [],
        external_object_sequences: [],
      });
      expect(actual.metadata['user_version']).toBe(41);
      expect(migrated.pragma('integrity_check', { simple: true })).toBe('ok');
    },
  );

  it('accepts pre-ledger startup DDL after the upgrade and retains archive indexes', () => {
    const filename = tempDbPath();
    const previous = versionOneClient(filename);
    const operatorIndex =
      'CREATE INDEX IF NOT EXISTS idx_inbox_items_state ON inbox_items (state)';
    previous.exec(operatorIndex);
    previous.exec(`
      INSERT INTO inbox_items (id, monitor_id, urgency, title, created_at, updated_at)
      VALUES ('retained-id', 'm', 'normal', 'Retained item', 300, 300);
    `);
    previous.close();

    const migrated = migrationClient(filename);
    const upgraded = retainedMigrationState(migrated);
    migrated.close();

    const older = new Database(filename);
    migrationClients.add(older);
    // Released core 0.16.0's table creation and runtime index statements.
    older.exec(`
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
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_verify_artifacts_object
        ON verify_artifacts (workspace_path, monitor_id, object_key);
      CREATE INDEX IF NOT EXISTS idx_monitor_events_object_sequence
        ON monitor_events (
          monitor_id, workspace_path, object_key, sequence, admission_sequence
        );
    `);
    older.exec(operatorIndex);
    const beforeReopen = retainedMigrationState(older);
    // None of it changes the schema, so it writes no page.
    expect(beforeReopen.schema).toEqual(upgraded.schema);
    expect(
      beforeReopen.schema.filter(
        ({ type, tbl_name }) =>
          type === 'index' &&
          ['inbox_items', 'legacy_inbox_items'].includes(tbl_name),
      ),
    ).toMatchObject([
      { name: 'idx_inbox_items_state', tbl_name: 'legacy_inbox_items' },
      { name: 'sqlite_autoindex_inbox_items_1', tbl_name: 'inbox_items' },
      {
        name: 'sqlite_autoindex_legacy_inbox_items_1',
        tbl_name: 'legacy_inbox_items',
      },
    ]);
    expect(beforeReopen.data['inbox_items']).toEqual([]);
    expect(beforeReopen.data['legacy_inbox_items']).toEqual(
      upgraded.data['legacy_inbox_items'],
    );
    older.close();

    const reopened = migrationClient(filename);
    const afterReopen = retainedMigrationState(reopened);
    expect(afterReopen.schema).toEqual(beforeReopen.schema);
    expect(afterReopen.data).toEqual(beforeReopen.data);
    expect(recordedMigrationVersions(reopened)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
  });

  it.each([
    {
      type: 'table',
      name: 'Legacy_Inbox_Items',
      version: 0,
      setup: `CREATE TABLE Legacy_Inbox_Items AS SELECT * FROM inbox_items`,
      recover: 'ALTER TABLE Legacy_Inbox_Items RENAME TO operator_inbox_backup',
      recoveredName: 'operator_inbox_backup',
    },
    {
      type: 'index',
      name: 'legacy_inbox_items',
      version: 1,
      setup: 'CREATE INDEX legacy_inbox_items ON inbox_items (state)',
      recover: `
        DROP INDEX legacy_inbox_items;
        CREATE INDEX operator_inbox_state ON inbox_items (state);
      `,
      recoveredName: 'operator_inbox_state',
    },
  ])(
    'refuses a version $version inbox archive name collision with a $type and upgrades after recovery',
    ({ type, name, version, setup, recover, recoveredName }) => {
      const filename = tempDbPath();
      const previous =
        version === 0 ? migrationClient(filename) : versionOneClient(filename);
      if (version === 0) restoreUnversionedDatabase(previous);
      previous.pragma('journal_mode = DELETE');
      previous.exec(`
        INSERT INTO inbox_items
          (id, monitor_id, urgency, title, state, created_at, updated_at, acked_at)
        VALUES ('acknowledged', 'm', 'normal', 'Retained item', 'acked', 300, 400, 400);
        INSERT INTO monitor_events (id, monitor_id, source_name, urgency, title, created_at)
        VALUES ('e', 'm', 'file-fingerprint', 'normal', 'Retained event', 200);
      `);
      previous.exec(setup);
      const before = retainedMigrationState(previous);

      expect(() => migrationClient(filename)).toThrow(
        `Database ${previous.name} reserves legacy_inbox_items for the removed inbox archive. Rename or recreate ${type} "${name}" under a different name, preserving any dependent objects, then reopen the database.`,
      );
      expect(retainedMigrationState(previous)).toEqual(before);

      previous.exec(recover);
      const recovered = retainedMigrationState(previous);
      previous.close();

      const migrated = migrationClient(filename);
      const after = retainedMigrationState(migrated);
      expect(recordedMigrationVersions(migrated)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ]);
      expect(after.data['legacy_inbox_items']).toEqual(
        before.data['inbox_items'],
      );
      expect(after.data['inbox_items']).toEqual([]);
      expect(after.data['monitor_events']).toEqual(
        before.data['monitor_events'],
      );
      expect(after.schema).toContainEqual(
        expect.objectContaining({
          name: recoveredName,
          type,
          tbl_name: type === 'index' ? 'legacy_inbox_items' : recoveredName,
        }),
      );
      if (type === 'table') {
        expect(after.data[recoveredName]).toEqual(
          recovered.data[recoveredName],
        );
      }
      expect(migrated.pragma('integrity_check', { simple: true })).toBe('ok');
    },
  );

  it('archives the inbox with a same-named trigger and preserves its behavior', () => {
    const filename = tempDbPath();
    const previous = versionOneClient(filename);
    previous.exec(`
      INSERT INTO inbox_items (id, monitor_id, urgency, title, created_at, updated_at)
      VALUES ('retained', 'm', 'normal', 'Original title', 300, 300);
      CREATE TABLE operator_audit (id TEXT, title TEXT);
      CREATE TRIGGER legacy_inbox_items AFTER UPDATE OF title ON inbox_items
      BEGIN
        INSERT INTO operator_audit VALUES (NEW.id, NEW.title);
      END;
    `);
    previous.close();

    const migrated = migrationClient(filename);
    expect(recordedMigrationVersions(migrated)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(retainedMigrationState(migrated).schema).toContainEqual(
      expect.objectContaining({
        name: 'legacy_inbox_items',
        type: 'trigger',
        tbl_name: 'legacy_inbox_items',
      }),
    );
    migrated.exec("UPDATE legacy_inbox_items SET title = 'Updated title'");
    expect(migrated.prepare('SELECT * FROM operator_audit').all()).toEqual([
      { id: 'retained', title: 'Updated title' },
    ]);
  });

  it('upgrades after recreating a conflicting view and its dependent view in one transaction', () => {
    const filename = tempDbPath();
    const previous = versionOneClient(filename);
    previous.exec(`
      INSERT INTO inbox_items (id, monitor_id, urgency, title, created_at, updated_at)
      VALUES ('retained', 'm', 'normal', 'Inbox item', 300, 300);
      CREATE TABLE operator_records (id TEXT PRIMARY KEY);
      INSERT INTO operator_records VALUES ('operator-record');
      CREATE TRIGGER Legacy_Inbox_Items AFTER INSERT ON operator_records
      BEGIN
        SELECT 1;
      END;
      CREATE VIEW Legacy_Inbox_Items AS SELECT id FROM operator_records;
      CREATE VIEW operator_consumer AS SELECT id FROM Legacy_Inbox_Items;
    `);
    const before = retainedMigrationState(previous);
    const viewRows = previous.prepare('SELECT * FROM operator_consumer').all();

    expect(() => migrationClient(filename)).toThrow(
      `Database ${previous.name} reserves legacy_inbox_items for the removed inbox archive. Rename or recreate view "Legacy_Inbox_Items" under a different name, preserving any dependent objects, then reopen the database.`,
    );
    expect(retainedMigrationState(previous)).toEqual(before);

    previous.transaction(() => {
      previous.exec(`
        CREATE VIEW operator_inbox_view AS SELECT id FROM operator_records;
        DROP VIEW operator_consumer;
        CREATE VIEW operator_consumer AS SELECT id FROM operator_inbox_view;
        DROP VIEW Legacy_Inbox_Items;
      `);
    })();
    previous.close();

    const migrated = migrationClient(filename);
    const after = retainedMigrationState(migrated);
    expect(recordedMigrationVersions(migrated)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(after.data['legacy_inbox_items']).toEqual(
      before.data['inbox_items'],
    );
    expect(after.schema).toContainEqual(
      before.schema.find(({ type }) => type === 'trigger'),
    );
    expect(migrated.prepare('SELECT * FROM operator_inbox_view').all()).toEqual(
      viewRows,
    );
    expect(migrated.prepare('SELECT * FROM operator_consumer').all()).toEqual(
      viewRows,
    );
  });

  it('reopens a correctly shaped ledger with a mixed-case name', () => {
    const filename = tempDbPath();
    const first = migrationClient(filename);
    first.exec(`
      ALTER TABLE agentmonitors_migrations RENAME TO ledger_before_rename;
      ALTER TABLE ledger_before_rename RENAME TO AgentMonitors_Migrations;
    `);
    const before = retainedMigrationState(first);
    const reopened = migrationClient(filename);
    expect(recordedMigrationVersions(reopened)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(retainedMigrationState(reopened)).toEqual(before);
  });

  it('refuses a ledger missing the positive version constraint', () => {
    const filename = tempDbPath();
    const raw = new Database(filename);
    migrationClients.add(raw);
    raw.exec(`
      CREATE TABLE agentmonitors_migrations (version INTEGER PRIMARY KEY);
      INSERT INTO agentmonitors_migrations VALUES (1);
    `);
    const before = retainedMigrationState(raw);
    expect(() => migrationClient(filename)).toThrow(
      'unexpected schema for migration ledger table agentmonitors_migrations',
    );
    expect(retainedMigrationState(raw)).toEqual(before);
  });

  it('retries the WAL transition after a competing reader releases its lock', () => {
    const filename = tempDbPath();
    const reader = new Database(filename);
    migrationClients.add(reader);
    reader.exec('CREATE TABLE legacy_probe (value TEXT); BEGIN');
    reader.prepare('SELECT value FROM legacy_probe').all();

    const nativePragma = Database.prototype.pragma;
    let contention: unknown;
    vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
      this: Database.Database,
      ...args: Parameters<Database.Database['pragma']>
    ) {
      if (args[0] !== 'journal_mode = WAL' || !reader.inTransaction) {
        return nativePragma.apply(this, args);
      }
      nativePragma.call(this, 'busy_timeout = 0');
      try {
        return nativePragma.apply(this, args);
      } catch (error) {
        contention = error;
        throw error;
      } finally {
        reader.exec('ROLLBACK');
        nativePragma.call(this, 'busy_timeout = 5000');
      }
    });

    const migrated = migrationClient(filename);
    expect(contention).toMatchObject({ code: 'SQLITE_BUSY' });
    expect(migrated.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(recordedMigrationVersions(migrated)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
  });

  it('refuses a version newer than it supports without changing the schema or journal mode', () => {
    const filename = tempDbPath();
    const raw = new Database(filename);
    migrationClients.add(raw);
    raw.exec(`
      CREATE TABLE agentmonitors_migrations (version INTEGER PRIMARY KEY CHECK (version > 0));
      INSERT INTO agentmonitors_migrations VALUES (1), (2), (3), (4), (5), (6), (7), (8), (9), (10), (11), (12), (13);
      CREATE TABLE future_data (value TEXT);
      INSERT INTO future_data VALUES ('retained');
    `);
    const before = retainedMigrationState(raw);
    expect(() => migrationClient(filename)).toThrow(
      'schema version 13, newer than the supported version 12',
    );
    expect(retainedMigrationState(raw)).toEqual(before);
  });

  it.each(['delete', 'wal'] as const)(
    'refuses a newer migration committed while opening from %s mode',
    (mode) => {
      const filename = tempDbPath();
      migrationClient(filename).close();
      const writer = new Database(filename);
      migrationClients.add(writer);
      writer.pragma(`journal_mode = ${mode}`);
      writer.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE monitor_events RENAME COLUMN title TO future_title;
        INSERT INTO agentmonitors_migrations VALUES (13);
      `);

      let observedSetupBusy: unknown;
      if (mode === 'delete') {
        const nativePragma = Database.prototype.pragma;
        vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
          this: Database.Database,
          ...args: Parameters<Database.Database['pragma']>
        ) {
          migrationClients.add(this);
          if (args[0] !== 'journal_mode = WAL' || !writer.inTransaction) {
            return nativePragma.apply(this, args);
          }
          nativePragma.call(this, 'busy_timeout = 0');
          try {
            return nativePragma.apply(this, args);
          } catch (error) {
            observedSetupBusy = error;
            throw error;
          } finally {
            writer.exec('COMMIT');
            nativePragma.call(this, 'busy_timeout = 5000');
          }
        });
      } else {
        const nativeTransaction = Database.prototype.transaction;
        vi.spyOn(Database.prototype, 'transaction').mockImplementation(
          function (this: Database.Database, callback) {
            migrationClients.add(this);
            // Let the newer migration commit before the opener takes its writer lock.
            if (writer.inTransaction) writer.exec('COMMIT');
            return nativeTransaction.call(this, callback);
          },
        );
      }

      expect(() => migrationClient(filename)).toThrow(
        'schema version 13, newer than the supported version 12',
      );
      if (mode === 'delete') {
        expect(observedSetupBusy).toMatchObject({ code: 'SQLITE_BUSY' });
      }
      expect(recordedMigrationVersions(writer)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13,
      ]);
      expect(columnNames(filename, 'monitor_events')).toContain('future_title');
      expect(writer.pragma('user_version', { simple: true })).toBe(0);
    },
  );
});

/** The columns schema version 6 appends to `agent_sessions` (002 §6.3). */
const HOST_PROCESS_COLUMNS = [
  'host_process_kind',
  'host_process_pid',
  'host_process_start_time',
  'host_process_detail',
  'host_process_observed_at',
  'host_process_surface',
  'suspended_at',
  'suspension_expires_at',
] as const;
const HOST_PROCESS_COLUMN_SQL =
  ', host_process_kind TEXT, host_process_pid INTEGER, host_process_start_time TEXT, host_process_detail TEXT, host_process_observed_at INTEGER, host_process_surface TEXT, suspended_at INTEGER, suspension_expires_at INTEGER';

/**
 * Compare a migrated state with one captured before schema version 6: every
 * copied session gains only NULL host-process columns, appended to the table,
 * and the schema gains only the write fence and empty inbox of version 8 and
 * the events package's tables of version 11.
 */
function withoutLaterMigrations(
  state: ReturnType<typeof retainedMigrationState>,
): ReturnType<typeof retainedMigrationState> {
  const sessions = state.data['agent_sessions']?.map((row) => {
    for (const column of HOST_PROCESS_COLUMNS) expect(row[column]).toBeNull();
    return Object.fromEntries(
      Object.entries(row).filter(
        ([column]) =>
          !(HOST_PROCESS_COLUMNS as readonly string[]).includes(column),
      ),
    );
  });
  return {
    ...state,
    schema: state.schema
      .filter(
        ({ type, name, tbl_name }) =>
          tbl_name !== 'inbox_items' &&
          !tbl_name.startsWith('events_') &&
          name !== 'idx_session_event_state_event' &&
          (type !== 'trigger' || !/^fence_/.test(name)),
      )
      .map((row) =>
        row.name === 'agent_sessions' && row.sql !== null
          ? { ...row, sql: row.sql.replace(HOST_PROCESS_COLUMN_SQL, '') }
          : row,
      ),
    data: {
      ...Object.fromEntries(
        Object.entries(state.data).filter(
          ([table]) => !table.startsWith('events_'),
        ),
      ),
      ...(sessions ? { agent_sessions: sessions } : {}),
    },
  };
}

/** Capture supplied durable input for equality checks; this is not a generated expected-output snapshot. */
function retainedMigrationState(client: Database.Database) {
  const schema = client
    .prepare<
      [],
      IMigrationSchemaObject
    >('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name')
    .all();
  const data = Object.fromEntries(
    schema
      .filter((row) => row.type === 'table')
      .map((row) => [
        row.name,
        client
          .prepare<
            [],
            Record<string, unknown>
          >(`SELECT * FROM ${quoteMigrationIdentifier(row.name)} ORDER BY ${row.sql?.includes('WITHOUT ROWID') ? '1, 2, 3' : 'rowid'}`)
          .all(),
      ]),
  );
  const metadata = Object.fromEntries(
    [
      'schema_version',
      'user_version',
      'application_id',
      'journal_mode',
      'foreign_keys',
      'busy_timeout',
      'legacy_alter_table',
      'writable_schema',
      'recursive_triggers',
    ].map((name) => [name, client.pragma(name, { simple: true })]),
  );
  return { schema, data, metadata };
}

/** Seed archived inbox, runtime, and journal rows before receipt storage (002 §3.2). */
function seedVersionThreeDatabase(filename: string): Database.Database {
  const client = migrationClient(filename);
  restoreVersionThreeDatabase(client);
  client.exec(`
    PRAGMA user_version = 41;
    INSERT INTO legacy_inbox_items
      (id, monitor_id, state, urgency, title, created_at, updated_at, acked_at)
    VALUES ('archived-item', 'build-health', 'acked', 'normal', 'Build queued', 100, 200, 200);
    INSERT INTO monitor_state (id, workspace_path, monitor_id, source_state, notify_state, updated_at)
    VALUES ('checkpoint', '/workspace-a', 'build-health', '{"cursor":7}', '{}', 1767225600);
    INSERT INTO monitor_events (id, workspace_path, monitor_id, source_name, urgency, title, created_at)
    VALUES ('retained-event', '/workspace-a', 'build-health', 'build-system', 'normal', 'Build completed', 1767225600);
    INSERT INTO command_lives (life, workspace, boot, owner)
    VALUES ('retained-life', '/workspace-a', 'boot-a', 'null');
    INSERT INTO command_pids (life, pid) VALUES ('retained-life', 12002);
    INSERT INTO restart_sweeps (id, workspace, result)
    VALUES (99, '/workspace-a', '{"status":"complete","outcomes":[]}');
  `);
  return client;
}

describe('external receipt storage migration (002 §3.2, §15)', () => {
  it('adds empty receipt storage to version 3 and preserves all existing rows and schema objects', () => {
    const filename = tempDbPath();
    const original = seedVersionThreeDatabase(filename);
    expect(recordedMigrationVersions(original)).toEqual([1, 2, 3]);
    const before = retainedMigrationState(original);
    original.close();

    const migrated = migrationClient(filename);
    const after = withoutLaterMigrations(retainedMigrationState(migrated));
    expect(recordedMigrationVersions(migrated)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(after.data['external_event_receipts']).toEqual([]);
    expect(after.data['external_object_sequences']).toEqual([]);
    for (const [table, rows] of Object.entries(before.data)) {
      if (table !== 'agentmonitors_migrations' && table !== 'agent_sessions')
        expect(after.data[table]).toEqual(rows);
    }
    expect(
      after.schema.filter(
        ({ tbl_name }) =>
          ![
            'agent_sessions',
            'external_event_receipts',
            'external_object_sequences',
          ].includes(tbl_name),
      ),
    ).toEqual(
      before.schema.filter(({ tbl_name }) => tbl_name !== 'agent_sessions'),
    );
    expect(migrated.pragma('user_version', { simple: true })).toBe(41);
  });

  it('rolls back both tables and their indexes when the final index cannot be created', () => {
    const filename = tempDbPath();
    const original = seedVersionThreeDatabase(filename);
    original.exec(
      `CREATE INDEX idx_external_object_sequence_key ON monitor_state (monitor_id)`,
    );
    const before = retainedMigrationState(original);

    expect(() => migrationClient(filename)).toThrow(
      'index idx_external_object_sequence_key already exists',
    );
    expect(recordedMigrationVersions(original)).toEqual([1, 2, 3]);
    expect(retainedMigrationState(original)).toEqual(before);

    original.exec('DROP INDEX idx_external_object_sequence_key');
    original.close();
    expect(recordedMigrationVersions(migrationClient(filename))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
  });

  it('commits the baseline, inbox archive, and command journal before attempting receipt DDL', () => {
    const filename = tempDbPath();
    const previous = migrationClient(filename);
    restoreUnversionedDatabase(previous);
    previous.exec(`
      INSERT INTO inbox_items (id, monitor_id, urgency, title, created_at, updated_at)
      VALUES ('retained', 'm', 'normal', 'Archived on upgrade', 100, 100);
      CREATE INDEX idx_external_object_sequence_key ON monitor_state (monitor_id);
    `);
    const inboxRows = previous.prepare('SELECT * FROM inbox_items').all();

    expect(() => migrationClient(filename)).toThrow(
      'index idx_external_object_sequence_key already exists',
    );
    expect(recordedMigrationVersions(previous)).toEqual([1, 2, 3]);
    const after = retainedMigrationState(previous);
    expect(after.data['legacy_inbox_items']).toEqual(inboxRows);
    expect(after.data['inbox_items']).toBeUndefined();
    expect(after.data['command_lives']).toEqual([]);
    expect(after.data['command_pids']).toEqual([]);
    expect(after.data['restart_sweeps']).toEqual([]);
    expect(after.data['external_event_receipts']).toBeUndefined();
    expect(after.data['external_object_sequences']).toBeUndefined();
  });

  it.each(['fresh', 'version-3'] as const)(
    'serializes independent processes opening each %s database',
    async (shape) => {
      const filenames = Array.from({ length: 3 }, tempDbPath);
      if (shape === 'version-3') {
        for (const filename of filenames)
          seedVersionThreeDatabase(filename).close();
      }

      const children = Array.from({ length: 4 }, () => {
        const child = spawn(
          process.execPath,
          [
            '--experimental-transform-types',
            '--import',
            path.resolve('src/runtime/__fixtures__/typescript-loader.ts'),
            path.resolve('src/storage/fixtures/migration-open-child.ts'),
            ...filenames,
          ],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 35_000,
            killSignal: 'SIGKILL',
          },
        );
        let output = '';
        let errors = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => {
          output += String(chunk);
        });
        child.stderr.setEncoding('utf8').on('data', (chunk) => {
          errors += String(chunk);
        });
        child.once('error', (error) => {
          errors += String(error);
        });
        const closed = new Promise<number | null>((resolve) =>
          child.once('close', resolve),
        );
        return {
          child,
          closed,
          get output() {
            return output;
          },
          get errors() {
            return errors;
          },
        };
      });

      try {
        for (const [index, filename] of filenames.entries()) {
          await vi.waitFor(
            () => {
              for (const peer of children) {
                expect(peer.output, peer.errors).toContain(
                  `ready ${String(index)}\n`,
                );
              }
            },
            { timeout: 8_000 },
          );
          writeFileSync(`${filename}.open`, 'open');
        }
        const codes = await Promise.all(children.map(({ closed }) => closed));
        expect(codes, children.map(({ errors }) => errors).join('\n')).toEqual([
          0, 0, 0, 0,
        ]);

        for (const filename of filenames) {
          const client = new Database(filename, { readonly: true });
          migrationClients.add(client);
          expect(recordedMigrationVersions(client)).toEqual([
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
          ]);
          expect(client.pragma('journal_mode', { simple: true })).toBe('wal');
          expect(client.pragma('integrity_check', { simple: true })).toBe('ok');
          expect(
            client.prepare('SELECT id FROM monitor_events').pluck().all(),
          ).toEqual(shape === 'version-3' ? ['retained-event'] : []);
          expect(
            client.prepare('SELECT id FROM legacy_inbox_items').pluck().all(),
          ).toEqual(shape === 'version-3' ? ['archived-item'] : []);
          expect(
            client.prepare('SELECT life FROM command_lives').pluck().all(),
          ).toEqual(shape === 'version-3' ? ['retained-life'] : []);
          client.close();
        }
      } finally {
        for (const { child } of children) {
          if (child.exitCode === null && child.signalCode === null)
            child.kill('SIGKILL');
        }
        await Promise.all(children.map(({ closed }) => closed));
      }
    },
    40_000,
  );
});

/** Seed ordinary rows and references before installing triggers, so any later audit row is an actual side effect. */
function seedTriggerMigration(
  dbPath: string,
  fixture: ITriggerMigrationCase,
): void {
  const client = migrationClient(dbPath);
  restoreUnversionedDatabase(client);
  if (fixture.legacy === 'both' || fixture.legacy === 'events') {
    client.exec(`DROP TABLE monitor_events; ${legacyEventsDDL}`);
  }
  if (fixture.legacy === 'both' || fixture.legacy === 'snapshots') {
    client.exec(`DROP TABLE monitor_snapshots; ${legacySnapshotsDDL}`);
  }
  client.exec(`
    CREATE INDEX retained_events_scope ON monitor_events(workspace_path, monitor_id, object_key);
    CREATE INDEX retained_snapshots_scope ON monitor_snapshots(workspace_path, monitor_id, object_key);
    CREATE TABLE retained_audit (kind TEXT NOT NULL, ref TEXT NOT NULL, related_count INTEGER NOT NULL);
    CREATE TABLE retained_auxiliary (id TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO retained_auxiliary VALUES ('aux', 'unchanged');
    PRAGMA user_version=41;
    PRAGMA application_id=534;
  `);
  client
    .prepare(
      `INSERT INTO monitor_events
    (id,workspace_path,monitor_id,source_name,urgency,title,summary,snapshot_text,object_key,baseline_strategy,created_at)
    VALUES (?, '/workspace', 'monitor', 'manual', 'normal', 'retained event', 'original summary', 'original content', 'object', 'net', 1793534400)`,
    )
    .run(retainedEventId);
  client
    .prepare(
      `INSERT INTO monitor_snapshots
    (id,workspace_path,monitor_id,object_key,event_id,content,created_at) VALUES (?, '/workspace', 'monitor', 'object', ?, 'original content',1793534400)`,
    )
    .run(retainedSnapshotId, retainedEventId);
  client
    .prepare(
      `INSERT INTO agent_sessions
    (id,adapter,host_session_id,agent_identity,role,workspace_path,hook_state_path,status,baseline_at,last_active_at,created_at,updated_at)
    VALUES (?, 'fixture','host','fixture','lead','/workspace','/owned/hook.json','active',1793534400,1793534400,1793534400,1793534400)`,
    )
    .run(retainedSessionId);
  client
    .prepare(
      `INSERT INTO session_event_state
    (id,session_id,event_id,diff_text,created_at,updated_at) VALUES ('projection',?,?,'recipient delta',1793534400,1793534400)`,
    )
    .run(retainedSessionId, retainedEventId);
  client
    .prepare(
      `INSERT INTO session_object_cursor
    (id,session_id,monitor_id,object_key,workspace_path,baseline_snapshot_id,baseline_content,updated_at)
    VALUES ('cursor',?,'monitor','object','/workspace',?,'original content',1793534400)`,
    )
    .run(retainedSessionId, retainedSnapshotId);
  client.exec(`CREATE TRIGGER "ordinary event audit" AFTER INSERT ON monitor_events
    BEGIN INSERT INTO retained_audit VALUES ('ordinary-event',NEW.id,0); END`);
  client.exec(`CREATE TRIGGER "ordinary snapshot audit" AFTER INSERT ON monitor_snapshots
    BEGIN INSERT INTO retained_audit VALUES ('ordinary-snapshot',NEW.id,0); END`);
  for (const dependency of fixture.dependencies) {
    const name = fixture.quoted ? `cross "${dependency}"; trigger` : dependency;
    const target = dependency.startsWith('snapshots')
      ? 'monitor_snapshots'
      : dependency.startsWith('events')
        ? 'monitor_events'
        : 'retained_auxiliary';
    const action =
      target === 'retained_auxiliary' ? 'UPDATE OF value' : 'INSERT';
    const source = dependency.endsWith('events')
      ? 'monitor_events'
      : 'monitor_snapshots';
    const condition =
      dependency === 'snapshots-events' ? ' WHERE id=NEW.event_id' : '';
    client.exec(`CREATE TRIGGER ${quoteMigrationIdentifier(name)} AFTER ${action} ON ${target}
      BEGIN INSERT INTO retained_audit SELECT '${dependency}',NEW.id,COUNT(*) FROM ${source}${condition}; END`);
  }
  client.close();
}

/** Exercise retained SQL on real inserts/updates, then undo only the probe work. */
function expectTriggerBehavior(
  client: Database.Database,
  dependencies: readonly TriggerDependency[],
): void {
  client.exec('SAVEPOINT retained_trigger_behavior');
  try {
    client
      .prepare(
        `INSERT INTO monitor_events (id,monitor_id,source_name,urgency,title,created_at)
      VALUES (?,'monitor','manual','normal','probe event',1793534401)`,
      )
      .run(probeEventId);
    client
      .prepare(
        `INSERT INTO monitor_snapshots (id,monitor_id,object_key,event_id,content,created_at)
      VALUES (?,'monitor','object',?,'probe content',1793534401)`,
      )
      .run(probeSnapshotId, probeEventId);
    client.exec("UPDATE retained_auxiliary SET value='probe' WHERE id='aux'");
    const expected = [
      { kind: 'ordinary-event', ref: probeEventId, related_count: 0 },
      { kind: 'ordinary-snapshot', ref: probeSnapshotId, related_count: 0 },
      ...dependencies.map((dependency) => ({
        kind: dependency,
        ref: dependency.startsWith('snapshots')
          ? probeSnapshotId
          : dependency.startsWith('events')
            ? probeEventId
            : 'aux',
        related_count: dependency.startsWith('auxiliary') ? 2 : 1,
      })),
    ].sort((a, b) => a.kind.localeCompare(b.kind));
    expect(
      client
        .prepare(
          'SELECT kind,ref,related_count FROM retained_audit ORDER BY kind',
        )
        .all(),
    ).toEqual(expected);
  } finally {
    client.exec(
      'ROLLBACK TO retained_trigger_behavior; RELEASE retained_trigger_behavior',
    );
  }
}

/** Spec 002 §1.1.7/§5.2 promises exact trigger preservation across the coordinated rebuild. */
describe('materialization migration preserves dependent legacy triggers (#534)', () => {
  const nativeExec = Database.prototype.exec;
  let nativeFailure: 'second-rebuild' | 'trigger-restoration' | undefined;
  let failureBoundary:
    | { eventOrdered: boolean; snapshotOrdered: boolean }
    | undefined;

  beforeEach(() => {
    nativeFailure = undefined;
    failureBoundary = undefined;
    // Delegate every production statement to native SQLite. Fault cases add an actual
    // duplicate-table DDL statement at a chosen boundary, never a fabricated Error.
    vi.spyOn(Database.prototype, 'exec').mockImplementation(function (
      this: Database.Database,
      statement: string,
    ) {
      migrationClients.add(this);
      const atSecondRebuild =
        nativeFailure === 'second-rebuild' &&
        statement.includes('CREATE TABLE monitor_snapshots_ordered');
      const atRestoration =
        nativeFailure === 'trigger-restoration' &&
        statement.startsWith('CREATE TRIGGER "ordinary snapshot audit"');
      if (atSecondRebuild || atRestoration) {
        failureBoundary = {
          eventOrdered: this.prepare<[], { name: string }>(
            'PRAGMA table_info(monitor_events)',
          )
            .all()
            .some((row) => row.name === 'sequence'),
          snapshotOrdered: this.prepare<[], { name: string }>(
            'PRAGMA table_info(monitor_snapshots)',
          )
            .all()
            .some((row) => row.name === 'sequence'),
        };
        return nativeExec.call(
          this,
          'CREATE TABLE retained_auxiliary (id TEXT)',
        );
      }
      return nativeExec.call(this, statement);
    });
  });

  const cases: readonly ITriggerMigrationCase[] = [
    {
      name: 'snapshot trigger reading events',
      legacy: 'both',
      dependencies: ['snapshots-events'],
    },
    {
      name: 'event trigger reading snapshots',
      legacy: 'both',
      dependencies: ['events-snapshots'],
    },
    {
      name: 'mutually dependent triggers',
      legacy: 'both',
      dependencies: ['snapshots-events', 'events-snapshots'],
    },
    {
      name: 'third-table trigger reading events',
      legacy: 'both',
      dependencies: ['auxiliary-events'],
    },
    {
      name: 'third-table trigger reading snapshots',
      legacy: 'both',
      dependencies: ['auxiliary-snapshots'],
    },
    { name: 'ordinary non-cross triggers', legacy: 'both', dependencies: [] },
    {
      name: 'quoted cross-trigger names',
      legacy: 'both',
      dependencies: ['snapshots-events', 'events-snapshots'],
      quoted: true,
    },
    {
      name: 'only events require rebuilding',
      legacy: 'events',
      dependencies: ['snapshots-events', 'auxiliary-events'],
    },
    {
      name: 'only snapshots require rebuilding',
      legacy: 'snapshots',
      dependencies: ['events-snapshots', 'auxiliary-snapshots'],
    },
  ];

  it.each(cases)(
    'opens and preserves $name without replaying copied rows',
    (fixture) => {
      const filename = tempDbPath();
      seedTriggerMigration(filename, fixture);
      const original = new Database(filename);
      migrationClients.add(original);
      original.pragma('foreign_keys=ON');
      const before = retainedMigrationState(original);
      expectTriggerBehavior(original, fixture.dependencies);
      expect(retainedMigrationState(original)).toEqual(before);
      original.close();

      // Expected success is derived from retained-trigger compatibility, not the old failure.
      const migrated = migrationClient(filename);
      const after = withoutLaterMigrations(retainedMigrationState(migrated));
      for (const table of ['monitor_events', 'monitor_snapshots']) {
        expect(
          migrated
            .prepare<[], { name: string }>(`PRAGMA table_info(${table})`)
            .all()
            .map((row) => row.name),
        ).toContain('sequence');
        expect(after.data[table]?.map((row) => row['sequence'])).toEqual([1]);
      }
      for (const row of before.schema.filter(
        (row) =>
          row.type === 'trigger' || (row.type === 'index' && row.sql !== null),
      )) {
        expect(
          after.schema.find((candidate) => candidate.name === row.name),
        ).toEqual(row);
      }
      for (const [table, rows] of Object.entries(before.data)) {
        if (table === 'sqlite_sequence') continue;
        const targetTable =
          table === 'inbox_items' ? 'legacy_inbox_items' : table;
        const actual = after.data[targetTable];
        expect(
          actual?.map((row) => {
            if (table !== 'monitor_events' && table !== 'monitor_snapshots')
              return row;
            // The additive columns are NULL on every copied event: each was
            // admitted where it committed (002 §2), and a legacy row's
            // definition fingerprint is unknown (#451).
            const {
              sequence: _sequence,
              admission_sequence: admissionSequence,
              definition_fingerprint: fingerprint,
              wake_on_delivery: wakeOnDelivery,
              acquired_at_ms: acquiredAt,
              ...publicRow
            } = row;
            expect(admissionSequence ?? null).toBeNull();
            expect(fingerprint ?? null).toBeNull();
            expect(acquiredAt ?? null).toBeNull();
            if (table === 'monitor_events') expect(wakeOnDelivery).toBe(0);
            return publicRow;
          }),
        ).toEqual(
          rows.map((row) => {
            if (table === 'agent_sessions')
              return {
                ...row,
                registered_at: null,
                closed_at:
                  row['status'] === 'dormant'
                    ? Number(row['dormant_at'] ?? row['updated_at']) * 1000
                    : null,
              };
            if (table !== 'monitor_events' && table !== 'monitor_snapshots')
              return row;
            const {
              sequence: _sequence,
              admission_sequence: _admissionSequence,
              definition_fingerprint: _fingerprint,
              wake_on_delivery: _wakeOnDelivery,
              acquired_at_ms: _acquiredAt,
              ...publicRow
            } = row;
            return publicRow;
          }),
        );
      }
      for (const [name, value] of Object.entries(before.metadata)) {
        if (name !== 'schema_version') {
          expect(after.metadata[name]).toEqual(value);
        }
      }
      expect(recordedMigrationVersions(migrated)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ]);
      expect(after.data['retained_audit']).toEqual([]);
      expect(migrated.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(migrated.pragma('foreign_key_check')).toEqual([]);
      expectTriggerBehavior(migrated, fixture.dependencies);
      expect(withoutLaterMigrations(retainedMigrationState(migrated))).toEqual(
        after,
      );
      migrated.close();

      const reopened = migrationClient(filename);
      expect(withoutLaterMigrations(retainedMigrationState(reopened))).toEqual(
        after,
      );
      expectTriggerBehavior(reopened, fixture.dependencies);
    },
  );

  it('does not churn retained triggers or schema on an already-current open', () => {
    const filename = tempDbPath();
    const fixture: ITriggerMigrationCase = {
      name: 'current',
      legacy: 'neither',
      dependencies: [
        'snapshots-events',
        'events-snapshots',
        'auxiliary-events',
        'auxiliary-snapshots',
      ],
      quoted: true,
    };
    seedTriggerMigration(filename, fixture);
    const client = migrationClient(filename);
    const before = retainedMigrationState(client);
    expectTriggerBehavior(client, fixture.dependencies);
    client.close();
    const reopened = migrationClient(filename);
    expect(retainedMigrationState(reopened)).toEqual(before);
    expectTriggerBehavior(reopened, fixture.dependencies);
  });

  it.each(['second-rebuild', 'trigger-restoration'] as const)(
    'rolls back every retained object after native DDL failure at %s',
    (boundary) => {
      const filename = tempDbPath();
      seedTriggerMigration(filename, {
        name: 'rollback',
        legacy: 'both',
        dependencies: [],
      });
      const observer = new Database(filename);
      migrationClients.add(observer);
      observer.pragma('foreign_keys=ON');
      const before = retainedMigrationState(observer);
      nativeFailure = boundary;
      let caught: unknown;
      try {
        migrationClient(filename);
      } catch (error) {
        caught = error;
      }
      nativeFailure = undefined;
      expect(caught).toMatchObject({
        name: 'SqliteError',
        code: 'SQLITE_ERROR',
        message: 'table retained_auxiliary already exists',
      });
      expect(failureBoundary).toEqual({
        eventOrdered: true,
        snapshotOrdered: boundary === 'trigger-restoration',
      });
      expect(retainedMigrationState(observer)).toEqual(before);
      observer.close();
      const fresh = new Database(filename);
      migrationClients.add(fresh);
      fresh.pragma('foreign_keys=ON');
      expect(retainedMigrationState(fresh)).toEqual(before);
      expectTriggerBehavior(fresh, []);
      fresh.close();
      // A later successful retry still owns the complete migration and original SQL.
      const recovered = migrationClient(filename);
      expectTriggerBehavior(recovered, []);
    },
  );
});

/**
 * Upgrade of a store written before unretained admission outcomes were
 * durable (002 §2, `observation_history`; #497): drop rows need two new
 * `observation_history` columns, completed retries and queued retries need an
 * admission position, and doctor/explain need three indexes. If any additive
 * step regressed, every drop on an upgraded install would fail its insert and
 * roll back its span, while fresh-store tests stayed green.
 *
 * Two starting points: the schema just before this change (events already
 * carry `sequence`), and an older one whose `monitor_events` predates it, so
 * the order migration rebuilds the table before the event index is created.
 */
describe('unretained admission migration (#497)', () => {
  const sql = String.raw;
  const PRE_497_OBSERVATION_HISTORY = sql`
    CREATE TABLE observation_history (
      id TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      workspace_path TEXT,
      source_name TEXT NOT NULL,
      observation_data TEXT NOT NULL DEFAULT '{}',
      result TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `;
  const PRE_497_RETRY_OUTBOX = sql`
    CREATE TABLE materialization_retry_outbox (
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
      updated_at INTEGER NOT NULL
    );
  `;
  /** `monitor_events` columns shared by both starting points, after the key. */
  const EVENT_COLUMNS = sql`
      id TEXT NOT NULL UNIQUE,
      workspace_path TEXT,
      monitor_id TEXT NOT NULL,
      source_name TEXT NOT NULL,
      urgency TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      payload TEXT NOT NULL DEFAULT '{}',
      snapshot_metadata TEXT NOT NULL DEFAULT '{}',
      snapshot_text TEXT,
      diff_text TEXT,
      object_key TEXT,
      baseline_strategy TEXT,
      query_scope TEXT NOT NULL DEFAULT '{}',
      tags TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL
  `;
  const LEGACY_EVENT_AT = Math.floor(LEGACY_UPDATED_AT / 1000);
  const WORKSPACE = '/workspace/upgraded';

  function seedPre497(dbPath: string, events: 'ordered' | 'pre-sequence') {
    const sqlite = new Database(dbPath);
    try {
      sqlite.exec(PRE_497_OBSERVATION_HISTORY);
      sqlite.exec(PRE_497_RETRY_OUTBOX);
      sqlite.exec(
        events === 'ordered'
          ? `CREATE TABLE monitor_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, ${EVENT_COLUMNS})`
          : `CREATE TABLE monitor_events (${EVENT_COLUMNS})`,
      );
      // An event for the key the upgraded store will drop: it predates the
      // drop, so it must not supersede it.
      sqlite
        .prepare(
          `INSERT INTO monitor_events
             (id, workspace_path, monitor_id, source_name, urgency, title, object_key, created_at)
           VALUES ('legacy-event', ?, 'upgraded', 'test-source', 'normal', 'before', 'object-1', ?)`,
        )
        .run(WORKSPACE, LEGACY_EVENT_AT);
    } finally {
      sqlite.close();
    }
  }

  function indexNames(dbPath: string): string[] {
    const sqlite = new Database(dbPath, { readonly: true });
    try {
      return sqlite
        .prepare<[], { name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name`,
        )
        .all()
        .map(({ name }) => name);
    } finally {
      sqlite.close();
    }
  }

  it.each(['ordered', 'pre-sequence'] as const)(
    'adds the drop columns, admission columns and indexes to a pre-#497 store (%s events) and reports a drop recorded after the upgrade',
    (events) => {
      const dbPath = tempDbPath();
      seedPre497(dbPath, events);

      const db = createDb(dbPath);
      migrationClients.add(
        (db as unknown as { $client: Database.Database }).$client,
      );

      expect(columnNames(dbPath, 'observation_history')).toEqual(
        expect.arrayContaining([
          'unretained_object_key',
          'unretained_event_watermark',
        ]),
      );
      expect(columnNames(dbPath, 'monitor_events')).toEqual(
        expect.arrayContaining([
          'sequence',
          'admission_sequence',
          'definition_fingerprint',
        ]),
      );
      expect(columnNames(dbPath, 'materialization_retry_outbox')).toContain(
        'admission_sequence',
      );
      // The event index is created after the order migration's rebuild, so
      // it exists on the rebuilt table too.
      expect(indexNames(dbPath)).toEqual(
        expect.arrayContaining([
          'idx_observation_history_unretained',
          'idx_observation_history_outcome',
          'idx_monitor_events_object_sequence',
        ]),
      );

      const store = new RuntimeStore(db);
      store.recordObservationLoss({
        monitorId: 'upgraded',
        workspacePath: WORKSPACE,
        sourceName: 'test-source',
        objectKey: 'object-1',
        observationData: {
          error: 'Not retained for retry: capacity',
          notRetained: true,
          position: 1,
          spanSize: 1,
          objectKey: 'object-1',
        },
      });
      expect(
        store.outstandingUnretainedObservationLoss('upgraded', WORKSPACE),
      ).toMatchObject({ count: 1, objectKey: 'object-1' });

      // A later event for the key supersedes it on the upgraded store too.
      store.insertEvent({
        monitorId: 'upgraded',
        workspacePath: WORKSPACE,
        sourceName: 'test-source',
        urgency: 'normal',
        title: 'after',
        body: '',
        summary: '',
        payload: {},
        snapshotMetadata: {},
        snapshotText: null,
        diffText: null,
        objectKey: 'object-1',
        baselineStrategy: 'incremental',
        queryScope: {},
        tags: [],
        createdAt: new Date(LEGACY_UPDATED_AT),
      });
      expect(
        store.outstandingUnretainedObservationLoss('upgraded', WORKSPACE),
      ).toBeUndefined();
    },
  );

  // Regression (#497): a retry queued before positions were reserved has a
  // NULL outbox `admission_sequence` and predates every drop. Completing it
  // must stamp the event 0, not leave NULL: a NULL falls back to the commit
  // sequence, which sits above a drop recorded in the meantime, and would
  // clear that newer drop with older state.
  it('completes a pre-upgrade NULL-admission retry as admitted before a later drop of the same key, which stays outstanding', () => {
    const dbPath = tempDbPath();
    seedPre497(dbPath, 'ordered');
    const db = createDb(dbPath);
    const client = (db as unknown as { $client: Database.Database }).$client;
    migrationClients.add(client);
    const store = new RuntimeStore(db);

    const observedAt = new Date(LEGACY_UPDATED_AT);
    const [retry] = store.enqueueMaterializationRetries(
      [
        {
          workspacePath: WORKSPACE,
          monitorId: 'upgraded',
          sourceName: 'test-source',
          error: 'v1 failed',
          envelope: {
            monitor: {
              id: 'upgraded',
              displayName: 'upgraded',
              filePath: path.join(WORKSPACE, 'upgraded', 'MONITOR.md'),
              instructions: 'Handle it.',
              frontmatter: {
                watch: { type: 'test-source' },
                urgency: 'normal',
                urgencyMax: 'normal',
                baselineStrategy: 'incremental',
              },
            },
            observation: {
              title: 'object-1 v1',
              summary: 'object-1 v1',
              objectKey: 'object-1',
            },
            observedAt,
            effectiveUrgency: 'normal',
          },
        },
      ],
      observedAt,
    );
    if (!retry) throw new Error('expected a retry record');
    // The pre-upgrade shape: the row was queued before the column existed.
    client
      .prepare(
        "UPDATE events_log SET data = json_set(data, '$.admissionSequence', NULL) WHERE id = ?",
      )
      .run(retry.id);

    store.recordObservationLoss({
      monitorId: 'upgraded',
      workspacePath: WORKSPACE,
      sourceName: 'test-source',
      objectKey: 'object-1',
      observationData: {
        error: 'Not retained for retry: capacity',
        notRetained: true,
        position: 1,
        spanSize: 1,
        objectKey: 'object-1',
      },
    });

    const completed = completeMaterializationRetry(store, retry.id, {
      monitorId: 'upgraded',
      workspacePath: WORKSPACE,
      sourceName: 'test-source',
      urgency: 'normal',
      title: 'object-1 v1',
      body: '',
      summary: 'object-1 v1',
      payload: {},
      snapshotMetadata: {},
      snapshotText: null,
      diffText: null,
      objectKey: 'object-1',
      baselineStrategy: 'incremental',
      queryScope: {},
      tags: [],
      createdAt: observedAt,
      // The observing definition's fingerprint, carried by the caller's
      // materialization of the stored envelope (002 §5.3).
      definitionFingerprint: 'observing-def-fp',
    });

    // Completion stamps both additive columns: the admission position (0 for a
    // pre-upgrade row) and the observing definition's fingerprint.
    expect(
      client
        .prepare<
          [string],
          {
            admission_sequence: number | null;
            definition_fingerprint: string | null;
          }
        >(
          'SELECT admission_sequence, definition_fingerprint FROM monitor_events WHERE id = ?',
        )
        .get(completed.id),
    ).toEqual({
      admission_sequence: 0,
      definition_fingerprint: 'observing-def-fp',
    });
    expect(
      store.outstandingUnretainedObservationLoss('upgraded', WORKSPACE),
    ).toMatchObject({ count: 1, objectKey: 'object-1' });
  });
});

/**
 * Regression (#451 composed with #534): a database written by the definition
 * fingerprint change before materialization ordering existed has
 * `definition_fingerprint` populated but no `sequence`. The ordering rebuild
 * must carry the column and its values forward; dropping them would silently
 * turn every pending event's fingerprint back to "unknown" (002 §5.3: rows
 * without a fingerprint read as unknown, so staleness detection is lost).
 */
describe('ordering migration keeps definition_fingerprint (#451 + #534)', () => {
  const fingerprintedId = '01M6BFP5G00000000000000010';
  const unfingerprintedId = '01M6BFP5G00000000000000011';

  function seed(filename: string): void {
    const raw = new Database(filename);
    migrationClients.add(raw);
    raw.exec(
      legacyEventsDDL.replace(
        'created_at INTEGER NOT NULL',
        'created_at INTEGER NOT NULL, definition_fingerprint TEXT',
      ),
    );
    const insert = raw.prepare(
      `INSERT INTO monitor_events
         (id, monitor_id, source_name, urgency, title, created_at, definition_fingerprint)
       VALUES (?, 'm', 's', 'normal', 't', 1, ?)`,
    );
    insert.run(fingerprintedId, 'abc123def4567890');
    insert.run(unfingerprintedId, null);
    raw.close();
  }

  it('preserves stored fingerprint values and NULLs when rebuilding for sequence', () => {
    const filename = tempDbPath();
    seed(filename);
    const client = migrationClient(filename);
    const columns = client
      .prepare<[], { name: string }>('PRAGMA table_info(monitor_events)')
      .all()
      .map((c) => c.name);
    expect(columns).toContain('sequence');
    expect(columns.filter((c) => c === 'definition_fingerprint')).toHaveLength(
      1,
    );
    const rows = client
      .prepare<
        [],
        { id: string; definition_fingerprint: string | null }
      >('SELECT id, definition_fingerprint FROM monitor_events ORDER BY sequence')
      .all();
    expect(rows).toEqual([
      { id: fingerprintedId, definition_fingerprint: 'abc123def4567890' },
      { id: unfingerprintedId, definition_fingerprint: null },
    ]);
  });

  // Regression (#451 + #534 + #497): the ordering rebuild must carry every
  // additive `monitor_events` column it finds, not only the fingerprint. A
  // pre-sequence table holding an admission position (002 §2) must keep it,
  // or a completed retry would read as admitted where it committed and could
  // supersede a newer drop. The object-key index must exist on the rebuilt
  // table.
  it('carries admission_sequence and definition_fingerprint through the rebuild and indexes the rebuilt table', () => {
    const filename = tempDbPath();
    const raw = new Database(filename);
    migrationClients.add(raw);
    raw.exec(
      legacyEventsDDL.replace(
        'created_at INTEGER NOT NULL',
        'created_at INTEGER NOT NULL, definition_fingerprint TEXT, admission_sequence INTEGER',
      ),
    );
    const insert = raw.prepare(
      `INSERT INTO monitor_events
         (id, monitor_id, source_name, urgency, title, object_key, created_at,
          definition_fingerprint, admission_sequence)
       VALUES (?, 'm', 's', 'normal', 't', 'k', 1, ?, ?)`,
    );
    insert.run(fingerprintedId, 'abc123def4567890', 7);
    insert.run(unfingerprintedId, null, null);
    raw.close();

    const client = migrationClient(filename);
    const columns = client
      .prepare<[], { name: string }>('PRAGMA table_info(monitor_events)')
      .all()
      .map((c) => c.name);
    for (const column of [
      'sequence',
      'definition_fingerprint',
      'admission_sequence',
    ]) {
      expect(columns.filter((c) => c === column)).toHaveLength(1);
    }
    expect(
      client
        .prepare<
          [],
          {
            id: string;
            definition_fingerprint: string | null;
            admission_sequence: number | null;
          }
        >(
          'SELECT id, definition_fingerprint, admission_sequence FROM monitor_events ORDER BY sequence',
        )
        .all(),
    ).toEqual([
      {
        id: fingerprintedId,
        definition_fingerprint: 'abc123def4567890',
        admission_sequence: 7,
      },
      {
        id: unfingerprintedId,
        definition_fingerprint: null,
        admission_sequence: null,
      },
    ]);
    expect(
      client
        .prepare<[], { name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'monitor_events'",
        )
        .all()
        .map(({ name }) => name),
    ).toContain('idx_monitor_events_object_sequence');
  });
});

it('preserves pre-post projections and recovers keyed posts after reopening', () => {
  const dbPath = tempDbPath();
  const legacy = new Database(dbPath);
  migrationClients.add(legacy);
  legacy.exec(legacyEventsDDL);
  legacy.exec(`
    CREATE TABLE session_event_state (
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
      diff_text TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  for (const [id, firstNotifiedAt, acknowledgedAt] of [
    ['pending', null, null],
    ['claimed', 2, null],
    ['acknowledged', 2, 3],
  ] as const) {
    legacy
      .prepare(
        `
      INSERT INTO monitor_events (id, monitor_id, source_name, urgency, title, created_at)
      VALUES (?, 'release', 'schedule', 'normal', 'Release', 1)
    `,
      )
      .run(id);
    legacy
      .prepare(
        `
      INSERT INTO session_event_state (
        id, session_id, event_id, first_notified_at, acknowledged_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, 3)
    `,
      )
      .run(
        `projection-${id}`,
        retainedSessionId,
        id,
        firstNotifiedAt,
        acknowledgedAt,
      );
  }
  legacy.close();

  const store = new RuntimeStore(createDb(dbPath));
  expect(
    store.pendingEventsForSession(retainedSessionId).map(({ id }) => id),
  ).toEqual(['pending', 'claimed']);
  expect(
    store.unreadEventsForSession(retainedSessionId).map(({ id }) => id),
  ).toEqual(['pending', 'claimed']);
  expect(
    store
      .listEvents({ sessionId: retainedSessionId })
      .map((event) => [event.id, event.deliveryState, event.messageState]),
  ).toEqual([
    ['acknowledged', 'acknowledged', undefined],
    ['claimed', 'unread', undefined],
    ['pending', 'unread', undefined],
  ]);

  const open = (workspacePath: string, hostSessionId: string) =>
    store.openSession({
      adapter: 'test',
      hostSessionId,
      agentIdentity: hostSessionId,
      hookStatePath: path.join(workspacePath, `${hostSessionId}.json`),
      workspacePath,
    }).id;
  const workspace = path.dirname(dbPath);
  const recipient = open(workspace, 'recipient');
  const sibling = open(workspace, 'sibling');
  const otherWorkspace = open(path.join(workspace, 'other'), 'other');
  const first = store.insertMessageOnce(
    recipient,
    'Original',
    100,
    1,
    'request',
  );
  expect(first.created).toBe(true);
  store.closeSession(recipient);

  const reopened = new RuntimeStore(createDb(dbPath));
  expect(
    reopened.insertMessageOnce(recipient, 'Original', 100, 1, 'request'),
  ).toEqual({ eventId: first.eventId, created: false });
  expect(() =>
    reopened.insertMessageOnce(sibling, 'Original', 100, 1, 'request'),
  ).toThrow('This request key is already used for a different post');
  expect(
    reopened.insertMessageOnce(
      otherWorkspace,
      'Independent',
      100,
      1,
      'request',
    ),
  ).toMatchObject({ created: true });
  expect(reopened.pendingEventsForSession(recipient)).toMatchObject([
    { id: first.eventId, body: 'Original' },
  ]);
  expect(reopened.pendingEventsForSession(sibling)).toEqual([]);
});

describe('session end time repair (002 §3.2, schema version 9)', () => {
  it('scales ends recorded in seconds and leaves millisecond ends alone', () => {
    const filename = tempDbPath();
    const previous = migrationClient(filename);
    restoreVersionTenDatabase(previous);
    previous.exec(`
      DELETE FROM agentmonitors_migrations WHERE version >= 9;
      INSERT INTO agent_sessions
        (id, adapter, host_session_id, agent_identity, hook_state_path, status,
         baseline_at, last_active_at, created_at, updated_at, closed_at)
      VALUES
        ('seconds', 'a', 'h1', 'x', 'hook.json', 'dormant',
         100, 100, 100, 100, 1795000000),
        ('millis', 'a', 'h2', 'x', 'hook.json', 'dormant',
         100, 100, 100, 100, 1795000000123),
        ('open', 'a', 'h3', 'x', 'hook.json', 'active',
         100, 100, 100, 100, NULL);
    `);
    previous.close();

    const store = new RuntimeStore(createDb(filename));
    expect(store.getSessionById('seconds').endedAt).toEqual(
      new Date(1_795_000_000_000),
    );
    expect(store.getSessionById('millis').endedAt).toEqual(
      new Date(1_795_000_000_123),
    );
    expect(store.getSessionById('open').endedAt).toBeUndefined();
    expect(recordedMigrationVersions(migrationClient(filename))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
  });
});

describe('host-process evidence migration (002 §6.3, schema version 6)', () => {
  it('upgrades version 4 sessions without evidence and records evidence afterwards', () => {
    const filename = tempDbPath();
    const previous = migrationClient(filename);
    restoreVersionFourDatabase(previous);
    expect(recordedMigrationVersions(previous)).toEqual([1, 2, 3, 4]);
    expect(columnNames(filename, 'agent_sessions')).not.toContain(
      'host_process_kind',
    );
    previous.exec(`
      INSERT INTO agent_sessions
        (id, adapter, host_session_id, agent_identity, hook_state_path, status,
         baseline_at, last_active_at, created_at, updated_at)
      VALUES ('s', 'claude-code', 'host', 'agent', 'hook.json', 'active',
              100, 100, 100, 100);
    `);
    previous.close();

    const store = new RuntimeStore(createDb(filename));
    const migrated = store.getSessionById('s');
    expect(migrated.hostSessionId).toBe('host');
    expect(migrated.hostProcess).toBeUndefined();

    // A resume without evidence keeps none; a hook's evidence is recorded and
    // a later refresh without evidence keeps it.
    store.openSession({
      adapter: 'claude-code',
      hostSessionId: 'host',
      agentIdentity: 'agent',
      hookStatePath: 'hook.json',
    });
    expect(store.getSessionById('s').hostProcess).toBeUndefined();
    store.openSession({
      adapter: 'claude-code',
      hostSessionId: 'host',
      agentIdentity: 'agent',
      hookStatePath: 'hook.json',
      hostProcess: { kind: 'identified', pid: 4242, startTime: '987654' },
    });
    expect(store.getSessionById('s').hostProcess).toMatchObject({
      kind: 'identified',
      pid: 4242,
      startTime: '987654',
    });
    store.openSession({
      adapter: 'claude-code',
      hostSessionId: 'host',
      agentIdentity: 'agent',
      hookStatePath: 'hook.json',
    });
    expect(store.getSessionById('s').hostProcess).toMatchObject({
      kind: 'identified',
      pid: 4242,
    });
    store.openSession({
      adapter: 'claude-code',
      hostSessionId: 'host',
      agentIdentity: 'agent',
      hookStatePath: 'hook.json',
      hostProcess: { kind: 'unknown', reason: 'not verified' },
    });
    const unknown = store.getSessionById('s').hostProcess;
    expect(unknown).toMatchObject({ kind: 'unknown', reason: 'not verified' });
    expect(unknown?.observedAt).toBeInstanceOf(Date);

    const reopened = migrationClient(filename);
    expect(recordedMigrationVersions(reopened)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(
      reopened
        .prepare(
          'SELECT host_process_kind, host_process_pid, host_process_detail FROM agent_sessions',
        )
        .all(),
    ).toEqual([
      {
        host_process_kind: 'unknown',
        host_process_pid: null,
        host_process_detail: 'not verified',
      },
    ]);
  });
});
