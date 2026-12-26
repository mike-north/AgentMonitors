/** Where held observations are stored between decisions (002 §4.7). */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDb } from '../storage/db.js';
import { RuntimeStore } from './store.js';
import type { NotifyRuntimeState } from './types.js';

let client: Database.Database;
let store: RuntimeStore;

beforeEach(() => {
  const db = createDb(':memory:');
  ({ $client: client } = db as unknown as { $client: Database.Database });
  store = new RuntimeStore(db);
});
afterEach(() => client.close());

const item = (title: string) => ({
  monitor: { id: 'm' },
  observation: { title },
  observedAt: '2026-11-18T12:00:00.000Z',
});
const debounce = (seconds: number, ...titles: string[]) =>
  ({
    pendingDebounce: {
      observations: titles.map(item),
      dueAt: new Date(Date.UTC(2026, 10, 18, 12, 0, seconds)).toISOString(),
    },
  }) as unknown as NotifyRuntimeState;
const rollup = (...titles: string[]) =>
  ({
    pendingRollup: { observations: titles.map(item) },
  }) as unknown as NotifyRuntimeState;

const save = (
  notifyState: NotifyRuntimeState,
  monitorId = 'm',
  workspacePath: string | null = '/w',
) => {
  store.setMonitorState(monitorId, workspacePath, { notifyState });
};
const read = (monitorId = 'm', workspacePath: string | null = '/w') =>
  store.getMonitorState(monitorId, workspacePath).notifyState;
const stored = () =>
  client.prepare('SELECT id, data FROM events_log ORDER BY sequence').all();

it('adds to a batch without writing the earlier observations again', () => {
  save(debounce(5, 'a', 'b'));
  const before = stored();
  save(debounce(9, 'a', 'b', 'c'));
  expect(read()).toEqual(debounce(9, 'a', 'b', 'c'));
  expect(stored().slice(0, 2)).toEqual(before);
  expect(stored()).toHaveLength(3);
});

it('moves the deadline alone, earlier or later, also into the past', () => {
  save(debounce(5, 'a'));
  const before = stored();
  for (const seconds of [2, 40, -3600]) {
    save(debounce(seconds, 'a'));
    expect(read()).toEqual(debounce(seconds, 'a'));
  }
  expect(stored()).toEqual(before);
});

it('keeps nothing of a batch that went out, and starts the next one afresh', () => {
  save(debounce(5, 'a', 'b'));
  save(debounce(30, 'c'));
  expect(read()).toEqual(debounce(30, 'c'));
  expect(stored()).toHaveLength(1);
  save({ suppressedUntil: '2026-11-18T12:00:00.000Z' });
  expect(read()).toEqual({ suppressedUntil: '2026-11-18T12:00:00.000Z' });
  expect(stored()).toEqual([]);
});

it('keeps each monitor, workspace and kind of batch apart', () => {
  save({ ...debounce(5, 'a'), ...rollup('b') });
  save(rollup('global'), 'm', null);
  save(rollup('other'), 'n');
  save(rollup('b'));
  expect(read()).toEqual(rollup('b'));
  expect(read('m', null)).toEqual(rollup('global'));
  expect(read('n')).toEqual(rollup('other'));
});

it('rolls back with the transaction that changed it', () => {
  save(debounce(5, 'a'));
  const before = stored();
  expect(() =>
    client.transaction(() => {
      save(debounce(9, 'b', 'c'));
      expect(read()).toEqual(debounce(9, 'b', 'c'));
      throw new Error('undo');
    })(),
  ).toThrow('undo');
  expect(read()).toEqual(debounce(5, 'a'));
  expect(stored()).toEqual(before);
});

it('keeps a batch and its deadline however often releasing it fails', () => {
  save(debounce(5, 'a', 'b'));
  // SQLite itself ends the transaction, as a full disk does.
  client.exec(`CREATE TRIGGER fault BEFORE DELETE ON events_queue
    BEGIN SELECT RAISE(ROLLBACK, 'disk full'); END`);
  for (let attempt = 0; attempt < 10; attempt++) {
    expect(() => {
      save({});
    }).toThrow('disk full');
    expect(read()).toEqual(debounce(5, 'a', 'b'));
  }
  client.exec('DROP TRIGGER fault');
  save({});
  expect(read()).toEqual({});
  expect(stored()).toEqual([]);
});

it('does not blame the monitor when the database cannot be read', () => {
  save(rollup('a'));
  client.exec('ALTER TABLE events_queue RENAME TO missing');
  expect(() => read()).toThrow('no such table');
});

it('reports a stored observation that is damaged, for its own monitor', () => {
  save(rollup('a'));
  save(rollup('fine'), 'n');
  client
    .prepare(`UPDATE events_log SET data = '{' WHERE data LIKE '%"a"%'`)
    .run();
  expect(() => read()).toThrow(
    'Invalid notify state for monitor "m" in "/w": a held observation is malformed JSON',
  );
  expect(read('n')).toEqual(rollup('fine'));
});
