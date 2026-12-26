/**
 * A running older release and the current one share a workspace database
 * (002 §3.2). Releases through core 0.13 opened and closed the database files
 * after SQLite had locked them. On POSIX that releases SQLite's locks, so a
 * current process that closes its connection believes it is the last one and
 * removes the WAL the older process still writes to. Only separate processes
 * show this: connections in one process share lock bookkeeping.
 *
 * @see https://www.sqlite.org/howtocorrupt.html#_posix_advisory_locks_canceled_by_a_separate_thread_doing_close_
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { createDb } from './db.js';
import { restoreVersionSevenDatabase } from './fixtures/unversioned-database.js';

const sqliteModule = createRequire(import.meta.url).resolve('better-sqlite3');
const upgraded = /was upgraded by a newer Agent Monitors release/;
const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function native(filename: string): Database.Database {
  return (createDb(filename) as unknown as { $client: Database.Database })
    .$client;
}

/** A database as the release before the write fence left it. */
function versionSevenDatabase(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'am-mixed-version-'));
  roots.push(root);
  const filename = path.join(root, 'state.db');
  const client = native(filename);
  restoreVersionSevenDatabase(client);
  client.close();
  return filename;
}

const insertEvent = `INSERT INTO monitor_events
  (id, monitor_id, source_name, urgency, title, created_at)
  VALUES (?, 'monitor', 'file-fingerprint', 'normal', 'Changed', 1)`;

/**
 * Hold a connection the way a release did: `version` is the SQLite version it
 * bundles, and `dropLocks` repeats its open and close of each database file.
 */
async function startOlderProcess(
  filename: string,
  version: string,
  dropLocks: boolean,
): Promise<{
  write: (id: string) => Promise<string>;
  close: () => Promise<void>;
}> {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
      const fs = require('node:fs');
      const Database = require(process.argv[1]);
      const [, , filename, version, dropLocks] = process.argv;
      const db = new Database(filename);
      db.function('sqlite_version', () => version);
      db.pragma('journal_mode = WAL');
      db.prepare('SELECT count(*) FROM monitor_events').get();
      if (dropLocks === 'true')
        for (const suffix of ['', '-wal', '-shm'])
          fs.closeSync(fs.openSync(filename + suffix, 'r'));
      const insert = db.prepare(${JSON.stringify(insertEvent)});
      process.on('message', (id) => {
        if (id === null) {
          db.close();
          process.disconnect();
          return;
        }
        try {
          insert.run(id);
          process.send('committed');
        } catch (error) {
          process.send(error.message);
        }
      });
      process.send('open');
    `,
      sqliteModule,
      filename,
      version,
      String(dropLocks),
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  children.push(child);
  const reply = async () =>
    String(
      (await once(child, 'message', { signal: AbortSignal.timeout(5_000) }))[0],
    );
  expect(await reply()).toBe('open');
  return {
    write: async (id) => {
      const answered = reply();
      child.send(id);
      return await answered;
    },
    close: async () => {
      const exited = once(child, 'exit', {
        signal: AbortSignal.timeout(5_000),
      });
      child.send(null);
      expect(await exited).toEqual([0, null]);
    },
  };
}

/** One short current process: open, optionally commit an event, close. */
function currentProcess(filename: string, id?: string): void {
  const client = native(filename);
  try {
    if (id !== undefined) client.prepare(insertEvent).run(id);
  } finally {
    client.close();
  }
}

function eventIds(filename: string): unknown[] {
  const client = native(filename);
  try {
    expect(client.pragma('integrity_check', { simple: true })).toBe('ok');
    return client
      .prepare('SELECT id FROM monitor_events ORDER BY id')
      .pluck()
      .all();
  } finally {
    client.close();
  }
}

it('keeps every committed event when an older process has lost its locks', async () => {
  const filename = versionSevenDatabase();
  const older = await startOlderProcess(filename, '3.49.2', true);
  const committed: string[] = [];
  const olderWrite = async (id: string) => {
    const outcome = await older.write(id);
    if (outcome === 'committed') committed.push(id);
    return outcome;
  };

  expect(await olderWrite('event-1')).toBe('committed');
  currentProcess(filename);
  const second = await olderWrite('event-2');
  currentProcess(filename, 'event-3');
  committed.push('event-3');
  const fourth = await olderWrite('event-4');
  await older.close();

  // Every write that reported success survives, whichever process made it.
  expect(eventIds(filename)).toEqual(committed);
  // The older process is told, rather than left writing where nobody reads.
  expect(second).toMatch(upgraded);
  expect(fourth).toMatch(upgraded);
}, 20_000);

it('keeps a release that holds its locks writable after the upgrade', async () => {
  const filename = versionSevenDatabase();
  const older = await startOlderProcess(filename, '3.53.4', false);
  expect(await older.write('event-1')).toBe('committed');
  currentProcess(filename);
  expect(await older.write('event-2')).toBe('committed');
  currentProcess(filename, 'event-3');
  expect(await older.write('event-4')).toBe('committed');
  await older.close();
  expect(eventIds(filename)).toEqual([
    'event-1',
    'event-2',
    'event-3',
    'event-4',
  ]);
}, 20_000);

/** The tables core 0.13.0, the last lock-unsafe release, creates. */
const releasedTables = [
  'agent_sessions',
  'ephemeral_monitors',
  'inbox_items',
  'monitor_events',
  'monitor_snapshots',
  'monitor_state',
  'object_event_suppressions',
  'observation_history',
  'session_event_state',
  'session_object_cursor',
];

it('fences every row operation on every table a lock-unsafe release writes', () => {
  const filename = versionSevenDatabase();
  const client = native(filename);
  try {
    // A BEFORE trigger runs ahead of constraint checks, so an insert without
    // values reaches the fence. With no rows, only the catalog can show the
    // update and delete fences.
    client.function('sqlite_version', () => '3.49.2');
    for (const table of releasedTables) {
      expect(() =>
        client.prepare(`INSERT INTO ${table} DEFAULT VALUES`).run(),
      ).toThrow(upgraded);
      expect(
        client
          .prepare(
            `SELECT name FROM sqlite_schema
             WHERE type = 'trigger' AND tbl_name = ?
               AND name NOT LIKE '%_12' ORDER BY name`,
          )
          .pluck()
          .all(table),
      ).toEqual(
        ['delete', 'insert', 'update'].map((op) => `fence_${table}_${op}`),
      );
    }
  } finally {
    client.close();
  }
});

const insertInboxItem = `INSERT INTO inbox_items
  (id, monitor_id, urgency, title, created_at, updated_at)
  VALUES (?, 'monitor', 'normal', 'Queued', 1, 1)`;

it('fences an inbox that an older release already recreated and keeps its rows', () => {
  const filename = versionSevenDatabase();
  const older = new Database(filename);
  older.exec(`CREATE TABLE inbox_items (
    id TEXT PRIMARY KEY, session_id TEXT, monitor_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued', urgency TEXT NOT NULL,
    title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
    snapshot TEXT NOT NULL DEFAULT '{}', tags TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    acked_at INTEGER, completed_at INTEGER
  )`);
  older.prepare(insertInboxItem).run('kept');
  older.close();

  const client = native(filename);
  try {
    client.function('sqlite_version', () => '3.49.2');
    for (const write of [
      () => client.prepare(insertInboxItem).run('new'),
      () => client.exec("UPDATE inbox_items SET state = 'acked'"),
      () => client.exec('DELETE FROM inbox_items'),
    ])
      expect(write).toThrow(upgraded);
    expect(client.prepare('SELECT id, state FROM inbox_items').all()).toEqual([
      { id: 'kept', state: 'queued' },
    ]);
  } finally {
    client.close();
  }
});

it.each([
  'CREATE VIEW Inbox_Items AS SELECT * FROM legacy_inbox_items',
  'CREATE INDEX inbox_items ON legacy_inbox_items (state)',
])('upgrades a database whose operator ran %s', (statement) => {
  const filename = versionSevenDatabase();
  const operator = new Database(filename);
  operator.exec(statement);
  operator.close();
  const client = native(filename);
  try {
    client.function('sqlite_version', () => '3.49.2');
    expect(() => client.prepare(insertEvent).run('new')).toThrow(upgraded);
    expect(
      client
        .prepare(
          `SELECT sql FROM sqlite_schema WHERE name = 'inbox_items' COLLATE NOCASE`,
        )
        .pluck()
        .all(),
    ).toEqual([statement]);
  } finally {
    client.close();
  }
});

it.each([
  ['3.45.1', true],
  ['3.49.2', true],
  ['3.50.0', false],
  ['3.53.4', false],
  ['3.100.0', false],
  ['4.0.0', false],
])('fences SQLite %s: %s', (version, fenced) => {
  const filename = versionSevenDatabase();
  const client = native(filename);
  try {
    client.function('sqlite_version', () => version);
    client.pragma('synchronous = OFF');
    // Each operation is checked against a real row.
    const outcomes = [
      () => client.prepare(insertEvent).run('new'),
      () => client.exec("UPDATE monitor_events SET title = 'x'"),
      () => client.exec('DELETE FROM monitor_events'),
    ];
    if (fenced) {
      client.function('sqlite_version', () => '3.53.4');
      client.prepare(insertEvent).run('kept');
      client.function('sqlite_version', () => version);
      for (const write of outcomes) expect(write).toThrow(upgraded);
      expect(
        client.prepare('SELECT id, title FROM monitor_events').all(),
      ).toEqual([{ id: 'kept', title: 'Changed' }]);
    } else {
      for (const write of outcomes) expect(write).not.toThrow();
    }
  } finally {
    client.close();
  }
});
