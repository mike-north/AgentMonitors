/**
 * Schema version 11 moves waiting retries to the events package (002 §3.2).
 * Every case starts from a version 10 database.
 */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RuntimeStore } from '../runtime/store.js';
import { DEFERRED_RETRY_MESSAGE } from '../runtime/retry-queue.js';
import { completeMaterializationRetry } from '../runtime/retry-fixture.test-support.js';
import { createDb } from './db.js';
import {
  recordedMigrationVersions,
  restoreVersionTenDatabase,
} from './fixtures/unversioned-database.js';

const QUEUED_AT = 1_795_000_000;
let dir: string;
let file: string;
const clients: Database.Database[] = [];

function open() {
  const db = createDb(file);
  const client = (db as unknown as { $client: Database.Database }).$client;
  clients.push(client);
  return { client, store: new RuntimeStore(db) };
}

/** Reach the file without upgrading it, as an older process does. */
function connect() {
  const client = new Database(file);
  clients.push(client);
  return client;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'retry-migration-'));
  file = path.join(dir, 'state.db');
  const { client } = open();
  restoreVersionTenDatabase(client);
  client.close();
});

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  rmSync(dir, { recursive: true, force: true });
});

interface OldRow {
  id: string;
  monitorId?: string;
  workspacePath?: string | null;
  admission: number | null;
  attempts?: number;
  status?: 'pending' | 'terminal';
  createdAt?: number;
  envelope?: string;
}

const envelope = (id: string, monitorId: string) => ({
  monitor: {
    id: monitorId,
    displayName: monitorId,
    filePath: `/w/${monitorId}/MONITOR.md`,
    instructions: 'Handle it.',
    frontmatter: {
      watch: { type: 'test-source' },
      urgency: 'normal',
      urgencyMax: 'normal',
      baselineStrategy: 'incremental',
    },
  },
  observation: { title: id, summary: id, objectKey: id, snapshotText: 'é' },
  observedAt: '2026-11-18T12:00:00.123Z',
  effectiveUrgency: 'normal',
});

const INSERT = `INSERT INTO materialization_retry_outbox
  (id, workspace_path, monitor_id, source_name, envelope, envelope_bytes,
   attempt_count, status, next_attempt_at, last_error, created_at, updated_at,
   admission_sequence)
  VALUES (?, ?, ?, 'test-source', ?, 1, ?, ?, ?, ?, ?, ?, ?)`;

function queue(client: Database.Database, row: OldRow): void {
  const { id, monitorId = 'm', createdAt = QUEUED_AT, attempts = 0 } = row;
  client
    .prepare(INSERT)
    .run(
      id,
      row.workspacePath === undefined ? '/w' : row.workspacePath,
      monitorId,
      row.envelope ?? JSON.stringify(envelope(id, monitorId)),
      attempts,
      row.status ?? 'pending',
      row.status === 'terminal' ? null : createdAt + 9_999_999,
      `${id} failed`,
      createdAt,
      createdAt,
      row.admission,
    );
}

const summaries = (store: RuntimeStore, monitorId = 'm') =>
  store
    .listMaterializationRetries({ monitorId })
    .map((retry) => retry.envelope.observation.summary);

const eventFor = (summary: string) => ({
  monitorId: 'm',
  workspacePath: '/w',
  sourceName: 'test-source',
  urgency: 'normal' as const,
  title: summary,
  body: '',
  summary,
  payload: {},
  snapshotMetadata: {},
  snapshotText: null,
  diffText: null,
  objectKey: summary,
  baselineStrategy: 'incremental' as const,
  queryScope: {},
  tags: [],
  createdAt: new Date(),
});

describe('upgrading a database with waiting retries', () => {
  it('keeps every retry, in completion order, and each monitor apart', () => {
    const old = connect();
    // Ones queued before positions existed go first, then by position.
    queue(old, { id: 'third', admission: 9, createdAt: QUEUED_AT - 5 });
    queue(old, { id: 'second', admission: 4, attempts: 5, status: 'terminal' });
    queue(old, { id: 'first', admission: null, attempts: 3 });
    queue(old, { id: 'other', admission: 2, monitorId: 'n' });
    queue(old, { id: 'global', admission: 3, workspacePath: null });
    old.close();

    const { client, store } = open();
    expect(recordedMigrationVersions(client).at(-1)).toBe(12);
    expect(
      client.prepare('SELECT * FROM materialization_retry_outbox').all(),
    ).toEqual([]);
    const retries = store.listMaterializationRetries({
      monitorId: 'm',
      workspacePath: '/w',
    });
    // The oldest gets a fresh set of attempts and is due.
    expect(retries).toMatchObject([
      {
        status: 'pending',
        attemptCount: 0,
        lastError: 'first failed',
        createdAt: new Date(QUEUED_AT * 1_000),
        nextAttemptAt: new Date((QUEUED_AT + 1) * 1_000),
        sourceName: 'test-source',
        envelope: {
          ...envelope('first', 'm'),
          observedAt: new Date('2026-11-18T12:00:00.123Z'),
        },
      },
      { status: 'pending', lastError: DEFERRED_RETRY_MESSAGE },
      { status: 'pending', lastError: DEFERRED_RETRY_MESSAGE },
    ]);
    expect(retries.map((r) => r.envelope.observation.summary)).toEqual([
      'first',
      'second',
      'third',
    ]);
    expect(summaries(store, 'n')).toEqual(['other']);
    expect(store.materializationRetryMonitorIds(null)).toEqual(['m']);

    for (const { id, envelope: kept } of retries) {
      completeMaterializationRetry(
        store,
        id,
        eventFor(kept.observation.summary ?? ''),
      );
    }
    expect(
      client
        .prepare(
          'SELECT summary, admission_sequence AS admission FROM monitor_events ORDER BY sequence',
        )
        .all(),
    ).toEqual([
      { summary: 'first', admission: 0 },
      { summary: 'second', admission: 4 },
      { summary: 'third', admission: 9 },
    ]);
    expect(store.listMaterializationRetries()).toHaveLength(2);
  });

  it('moves them once, and leaves state it cannot read alone', () => {
    const old = connect();
    queue(old, { id: 'a', admission: 1 });
    const held = JSON.stringify({ pendingDebounce: { observations: ['x'] } });
    old
      .prepare(
        `INSERT INTO monitor_state (id, monitor_id, workspace_path, source_state, notify_state, updated_at)
         VALUES ('s', 'm', '/w', '1', ?, ?)`,
      )
      .run(held, QUEUED_AT);
    old.close();
    const first = open();
    const before = first.store.listMaterializationRetries();
    first.client.close();
    const { client, store } = open();
    expect(store.listMaterializationRetries()).toEqual(before);
    expect(before).toHaveLength(1);
    expect(
      client.prepare('SELECT notify_state FROM monitor_state').pluck().all(),
    ).toEqual([held]);
  });

  it('keeps them all when the upgrade fails, and moves them the next time', () => {
    const old = connect();
    queue(old, { id: 'a', admission: 1 });
    queue(old, { id: 'b', admission: 2 });
    old.exec(`CREATE TRIGGER fault BEFORE DELETE ON materialization_retry_outbox
      WHEN OLD.id = 'b' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(() => createDb(file)).toThrow('disk full');
    expect(recordedMigrationVersions(old).at(-1)).toBe(10);
    expect(
      old.prepare('SELECT id FROM materialization_retry_outbox').pluck().all(),
    ).toEqual(['a', 'b']);
    expect(old.prepare('SELECT * FROM events_log').all()).toEqual([]);
    old.exec('DROP TRIGGER fault');
    expect(summaries(open().store)).toEqual(['a', 'b']);
  });

  it('lets a damaged retry stop its own monitor and not the database', () => {
    const old = connect();
    queue(old, { id: 'broken', admission: 1, envelope: '{"monitor":' });
    queue(old, { id: 'fine', admission: 2, monitorId: 'n' });
    old.close();
    const { store } = open();
    expect(summaries(store, 'n')).toEqual(['fine']);
    expect(store.materializationRetrySummary('m', '/w')).toMatchObject({
      pending: 1,
      records: [{ lastError: 'broken failed' }],
    });
    expect(() => store.oldestMaterializationRetry('m', '/w')).toThrow();
  });
});

describe('an older process that is still running', () => {
  it('finds nothing to retry, and rolls back a batch it cannot queue', () => {
    const older = connect();
    queue(older, { id: 'a', admission: 1 });
    open();
    expect(
      older.prepare('SELECT * FROM materialization_retry_outbox').all(),
    ).toEqual([]);
    // Its batch saves the source's new state with the retry it queues. Refusing
    // the retry undoes both, so the source reports the same change again.
    const batch = older.transaction(() => {
      older.exec(
        `INSERT INTO monitor_state (id, monitor_id, source_state, updated_at)
         VALUES ('s', 'm', '2', 1)`,
      );
      queue(older, { id: 'lost', admission: 2 });
    });
    expect(() => batch.immediate()).toThrow(
      'This database was upgraded by a newer Agent Monitors release.',
    );
    expect(older.prepare('SELECT * FROM monitor_state').all()).toEqual([]);
  });
});
