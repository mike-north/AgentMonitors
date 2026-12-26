/**
 * Schema version 12 moves held batches to the events package (002 §3.2).
 * Every case starts from a version 10 database, the last released shape.
 */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RuntimeStore } from '../runtime/store.js';
import { createDb } from './db.js';
import {
  recordedMigrationVersions,
  restoreVersionTenDatabase,
} from './fixtures/unversioned-database.js';

const DUE = '2026-11-18T12:00:15.123Z';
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
  dir = mkdtempSync(path.join(tmpdir(), 'held-migration-'));
  file = path.join(dir, 'state.db');
  const { client } = open();
  restoreVersionTenDatabase(client);
  client.close();
});

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  rmSync(dir, { recursive: true, force: true });
});

/** An envelope from before urgency ranges, which has no effective urgency. */
const held = (title: string) => ({
  monitor: { id: 'm', instructions: 'é' },
  observation: { title, payload: { b: 1, a: [null] } },
  observedAt: '2026-11-18T12:00:00.123Z',
});

function save(
  client: Database.Database,
  monitorId: string,
  workspacePath: string | null,
  notifyState: unknown,
): void {
  client
    .prepare(
      `INSERT INTO monitor_state
         (id, monitor_id, workspace_path, source_state, notify_state, updated_at)
       VALUES (?, ?, ?, '{"ref":"A"}', ?, 1)`,
    )
    .run(
      `${monitorId}-${String(workspacePath)}`,
      monitorId,
      workspacePath,
      typeof notifyState === 'string'
        ? notifyState
        : JSON.stringify(notifyState),
    );
}

const columns = (client: Database.Database) =>
  client
    .prepare('SELECT notify_state FROM monitor_state ORDER BY id')
    .pluck()
    .all();

describe('upgrading a database with held batches', () => {
  it('keeps every observation, its order, its deadline and the other timing', () => {
    const debounce = {
      suppressedUntil: DUE,
      policyKey: 'p',
      pendingDebounce: {
        observations: [held('one'), held('two'), held('three')],
        dueAt: DUE,
      },
    };
    const rollup = {
      rollupLastFiredMinute: 5,
      pendingRollup: { observations: [held('x'), held('y')] },
    };
    // An old policy edit could leave both kinds on one monitor.
    const both = {
      pendingDebounce: { observations: [held('d')], dueAt: DUE },
      pendingRollup: { observations: [held('r')] },
    };
    const old = connect();
    save(old, 'm', '/a', debounce);
    save(old, 'm', '/b', rollup);
    save(old, 'm', null, both);
    save(old, 'idle', '/a', { suppressedUntil: DUE });
    old.close();

    const first = open();
    expect(recordedMigrationVersions(first.client).at(-1)).toBe(12);
    for (const { store } of [first, open()]) {
      expect(store.getMonitorState('m', '/a')).toEqual({
        sourceState: { ref: 'A' },
        notifyState: debounce,
      });
      expect(store.getMonitorState('m', '/b').notifyState).toEqual(rollup);
      expect(store.getMonitorState('m', null).notifyState).toEqual(both);
      expect(store.getMonitorState('idle', '/a').notifyState).toEqual({
        suppressedUntil: DUE,
      });
    }
    expect(columns(first.client).join()).not.toContain('pending');
  });

  it('leaves state it cannot read in place, for its own monitor to report', () => {
    const broken = '{"pendingDebounce":{"observations":["x"]}}';
    const old = connect();
    save(old, 'a-broken', '/w', broken);
    save(old, 'b-cut', '/w', ' {');
    save(old, 'fine', '/w', { pendingRollup: { observations: [held('x')] } });
    old.close();
    const { client, store } = open();
    expect(columns(client)).toEqual([broken, ' {', '{}']);
    expect(() => store.getMonitorState('a-broken', '/w')).toThrow(
      'Invalid notify state for monitor "a-broken"',
    );
    expect(
      store.getMonitorState('fine', '/w').notifyState.pendingRollup,
    ).toEqual({ observations: [held('x')] });
  });

  it('keeps every batch when the upgrade fails, and moves them the next time', () => {
    const state = { pendingRollup: { observations: [held('x'), held('y')] } };
    const old = connect();
    save(old, 'a', '/w', state);
    save(old, 'b', '/w', state);
    old.exec(`CREATE TRIGGER fault BEFORE UPDATE ON monitor_state
      WHEN OLD.monitor_id = 'b' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(() => createDb(file)).toThrow('disk full');
    expect(recordedMigrationVersions(old).at(-1)).toBe(11);
    expect(columns(old)).toEqual([
      JSON.stringify(state),
      JSON.stringify(state),
    ]);
    expect(old.prepare('SELECT * FROM events_log').all()).toEqual([]);
    old.exec('DROP TRIGGER fault');
    const { store } = open();
    for (const id of ['a', 'b'])
      expect(store.getMonitorState(id, '/w').notifyState).toEqual(state);
  });
});

describe('an older process that is still running', () => {
  it('sees no batch, and rolls back a change it cannot hold', () => {
    const older = connect();
    save(older, 'm', '/w', { pendingRollup: { observations: [held('x')] } });
    const { store } = open();
    expect(columns(older)).toEqual(['{}']);
    // It saves the source's new state in the same statement as the batch, so
    // refusing the batch makes the source report the change again.
    const next = JSON.stringify({
      pendingDebounce: { observations: [held('lost')], dueAt: DUE },
    });
    const refused =
      'This database was upgraded by a newer Agent Monitors release.';
    expect(() =>
      older
        .prepare(
          `UPDATE monitor_state SET source_state = '"B"', notify_state = ?`,
        )
        .run(next),
    ).toThrow(refused);
    expect(() => {
      save(older, 'new', '/w', next);
    }).toThrow(refused);
    // Work it does not hold still goes through.
    older.prepare(`UPDATE monitor_state SET notify_state = '{}'`).run();
    expect(store.getMonitorState('m', '/w')).toEqual({
      sourceState: { ref: 'A' },
      notifyState: { pendingRollup: { observations: [held('x')] } },
    });
  });

  it('cannot retire a declaration whose batch it would leave behind', () => {
    const older = connect();
    save(older, 'ephemeral:a', '/w', {
      pendingRollup: { observations: [held('x')] },
    });
    for (const id of ['ephemeral:a', 'ephemeral:b'])
      older
        .prepare(
          `INSERT INTO ephemeral_monitors
             (id, session_id, source_name, urgency, urgency_max, created_at, updated_at)
           VALUES (?, 's', 'file', 'normal', 'normal', 1, 1)`,
        )
        .run(id);
    const { store } = open();
    const retire = (id: string) =>
      older
        .prepare(`UPDATE ephemeral_monitors SET status = 'reaped' WHERE id = ?`)
        .run(id);
    expect(() => retire('ephemeral:a')).toThrow(
      'This database was upgraded by a newer Agent Monitors release.',
    );
    expect(retire('ephemeral:b').changes).toBe(1);
    store.setMonitorState('ephemeral:a', '/w', { notifyState: {} });
    expect(retire('ephemeral:a').changes).toBe(1);
  });
});
