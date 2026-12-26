/** Running, deferring and inspecting one key of a step (009 §5–§6). */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openEvents, type Events, type RetryPolicy } from './index.js';

const START = 1_000_000;
let dir: string;
let db: Database.Database;
let now: number;
let failing: boolean;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'events-keys-'));
  db = new Database(path.join(dir, 'events.sqlite'));
  db.exec('CREATE TABLE seen (n)');
  now = START;
  failing = false;
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A log whose step `save` records each event's data, or fails on request. */
function open(retry?: RetryPolicy): Events {
  const events = openEvents(db, { clock: () => new Date(now) });
  events.react({
    name: 'save',
    on: 'change',
    step: ({ cause }) => {
      if (cause.kind !== 'event') return undefined;
      db.prepare('INSERT INTO seen VALUES (?)').run(cause.event.data);
      if (failing) throw new Error('cannot save');
      return undefined;
    },
    ...(retry ? { retry } : {}),
  });
  return events;
}
const append = (events: Events, data: unknown, key = 'a') =>
  events.append({ topic: 'change', key, data }).event;
const seen = () => db.prepare('SELECT n FROM seen').pluck().all();

describe('runKey', () => {
  it("handles only that key's first event", () => {
    const events = open();
    append(events, 1);
    append(events, 2);
    append(events, 9, 'b');
    expect(events.runKey('save', 'a')).toEqual({ handled: true });
    expect(seen()).toEqual([1]);
    expect(events.pending('save').map(({ key }) => key)).toEqual(['a', 'b']);
  });

  it('reports a failure, counts it, and tries again before the retry time', () => {
    const events = open();
    append(events, 1);
    failing = true;
    expect(events.runKey('save', 'a')).toEqual({
      handled: false,
      error: new Error('cannot save'),
    });
    expect(events.pending('save')).toMatchObject([
      { attempts: 1, nextAttemptAt: new Date(now + 1_000) },
    ]);
    failing = false;
    expect(events.runKey('save', 'a')).toEqual({ handled: true });
    expect(seen()).toEqual([1]);
  });

  it('has nothing to do for an unknown, empty or failed key', () => {
    const events = open({ maxAttempts: 1 });
    expect(events.runKey('save', 'a')).toBeUndefined();
    append(events, 1);
    failing = true;
    events.runKey('save', 'a');
    failing = false;
    expect(events.runKey('save', 'a')).toBeUndefined();
    expect(events.retry('save', 'a')).toBe(true);
    expect(events.runKey('save', 'a')).toEqual({ handled: true });
  });

  it("commits or rolls back with the caller's transaction", () => {
    const events = open();
    append(events, 1);
    expect(() =>
      db.transaction(() => {
        expect(events.runKey('save', 'a')).toEqual({ handled: true });
        throw new Error('undo');
      })(),
    ).toThrow('undo');
    expect(seen()).toEqual([]);
    expect(events.pending('save')).toHaveLength(1);
    db.transaction(() => events.runKey('save', 'a'))();
    expect(seen()).toEqual([1]);
    expect(events.pending('save')).toEqual([]);
  });

  it('refuses a handoff or a reaction that is not registered here', () => {
    const events = open();
    events.react({ name: 'send', on: 'change', run: () => undefined });
    expect(() => events.runKey('send', 'a')).toThrow('No step named "send"');
    expect(() => events.runKey('other', 'a')).toThrow('No step named "other"');
  });

  it('throws both errors when a failed attempt cannot be recorded', () => {
    const events = open();
    append(events, 1);
    failing = true;
    db.exec(`CREATE TRIGGER full BEFORE UPDATE ON events_keys
      WHEN NEW.attempts > 0 BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(() => events.runKey('save', 'a')).toThrow(
      'cannot save Recording the failed attempt also failed: disk full',
    );
    expect(seen()).toEqual([]);
    expect(events.pending('save')).toHaveLength(1);
  });
});

describe('defer', () => {
  it('holds a key back until the given time without counting an attempt', async () => {
    const events = open();
    append(events, 1);
    append(events, 2, 'b');
    const until = new Date(now + 5_000);
    expect(events.defer('save', 'a', { until, reason: 'just failed' })).toBe(
      true,
    );
    await events.run();
    expect(seen()).toEqual([2]);
    expect(events.nextRunAt()).toEqual(until);
    expect(events.pending('save')).toMatchObject([
      {
        status: 'retrying',
        attempts: 0,
        lastError: 'just failed',
        nextAttemptAt: until,
        attemptedAt: new Date(now),
      },
    ]);
    now += 5_000;
    await events.run();
    expect(seen()).toEqual([2, 1]);
  });

  it('can wait longer than any retry, unless the clock moved back', async () => {
    const events = open();
    append(events, 1);
    const until = new Date(now + 3_600_000);
    events.defer('save', 'a', { until, reason: 'rate limited' });
    now += 1_000;
    await events.run();
    expect(seen()).toEqual([]);
    expect(events.nextRunAt()).toEqual(until);
    now = START - 1;
    expect(events.nextRunAt()).toEqual(new Date(now));
    await events.run();
    expect(seen()).toEqual([1]);
  });

  it('is refused for a key with no event, and for a failed key', () => {
    const events = open({ maxAttempts: 1 });
    const options = { until: new Date(now + 1), reason: 'later' };
    expect(events.defer('save', 'a', options)).toBe(false);
    append(events, 1);
    failing = true;
    events.runKey('save', 'a');
    expect(events.defer('save', 'a', options)).toBe(false);
    expect(events.pending('save')).toMatchObject([
      { status: 'failed', lastError: 'cannot save' },
    ]);
  });
});

describe('pending and get', () => {
  it('lists unhandled events in order, with the failure of the first one', () => {
    const events = open();
    const first = append(events, 'é');
    now += 10;
    const second = append(events, 2);
    append(events, 3, 'b');
    now += 10;
    failing = true;
    events.runKey('save', 'a');
    expect(events.pending('save', { key: 'a' })).toEqual([
      {
        id: first.id,
        key: 'a',
        sequence: first.sequence,
        recordedAt: new Date(START),
        bytes: 4,
        status: 'retrying',
        attempts: 1,
        lastError: 'cannot save',
        nextAttemptAt: new Date(now + 1_000),
        attemptedAt: new Date(now),
      },
      {
        id: second.id,
        key: 'a',
        sequence: second.sequence,
        recordedAt: new Date(START + 10),
        bytes: 1,
        status: 'waiting',
        attempts: 0,
      },
    ]);
    expect(events.pending('save')).toHaveLength(3);
    expect(events.pending('save', { limit: 1 })).toMatchObject([
      { id: first.id },
    ]);
    expect(events.pending('save', { id: second.id })).toMatchObject([
      { id: second.id, status: 'waiting' },
    ]);
    expect(events.pending('unknown')).toEqual([]);
  });

  it('reads one event with its data until it is pruned', () => {
    const events = open();
    const event = append(events, 1);
    expect(events.get(event.id)).toEqual(event);
    events.runKey('save', 'a');
    expect(events.get(event.id)).toEqual(event);
    events.prune({ topic: 'change', settledBefore: new Date(now + 1) });
    expect(events.get(event.id)).toBeUndefined();
  });
});

describe('delaysMs', () => {
  it('sets the delay after each failure, and repeats the last', () => {
    const events = open({ maxAttempts: 4, delaysMs: [5, 30] });
    append(events, 1);
    failing = true;
    const delays = [1, 2, 3, 4].map(() => {
      events.runKey('save', 'a');
      const [{ nextAttemptAt } = {}] = events.pending('save');
      return nextAttemptAt && nextAttemptAt.getTime() - now;
    });
    expect(delays).toEqual([5, 30, 30, undefined]);
    expect(events.pending('save')).toMatchObject([{ status: 'failed' }]);
  });

  it.each([[[]], [[0]], [[1.5]]])('refuses %j', (delaysMs) => {
    expect(() => open({ delaysMs })).toThrow(RangeError);
  });
});

describe('settle', () => {
  it("handles all of one key's events without running the step", () => {
    const events = open();
    append(events, 1);
    append(events, 2);
    append(events, 9, 'b');
    events.defer('save', 'a', { until: new Date(now + 5_000), reason: 'wait' });
    append(events, 3);
    expect(events.settle('save', 'a')).toBe(3);
    expect(events.settle('save', 'a')).toBe(0);
    expect(seen()).toEqual([]);
    expect(events.pending('save').map(({ key }) => key)).toEqual(['b']);
    // The next event does not inherit the old delay.
    append(events, 4);
    expect(events.runKey('save', 'a')).toEqual({ handled: true });
    expect(seen()).toEqual([4]);
  });

  it('releases a failed key, and rolls back with its caller', () => {
    const events = open({ maxAttempts: 1 });
    append(events, 1);
    failing = true;
    events.runKey('save', 'a');
    const before = events.pending('save');
    expect(before).toMatchObject([{ status: 'failed' }]);
    expect(() =>
      db.transaction(() => {
        events.settle('save', 'a');
        throw new Error('undo');
      })(),
    ).toThrow('undo');
    expect(events.pending('save')).toEqual(before);
    expect(events.settle('save', 'a')).toBe(1);
    expect(events.blocked()).toEqual([]);
  });

  it("keeps the key's state, and events another reaction still needs", () => {
    const events = open();
    events.react({
      name: 'count',
      on: 'change',
      step: ({ state }) => ({ state: Number(state ?? 0) + 1 }),
    });
    append(events, 1);
    events.runKey('count', 'a');
    append(events, 2);
    events.settle('count', 'a');
    const settledBefore = new Date(now + 1);
    expect(events.prune({ topic: 'change', settledBefore })).toBe(0);
    append(events, 3);
    events.runKey('count', 'a');
    expect(
      db
        .prepare("SELECT state FROM events_keys WHERE reaction = 'count'")
        .pluck()
        .get(),
    ).toBe('2');
    events.settle('save', 'a');
    expect(events.prune({ topic: 'change', settledBefore })).toBe(3);
  });
});
