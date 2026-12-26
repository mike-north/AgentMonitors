import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EventConflictError,
  EventDataError,
  openEvents,
  type EventDatabase,
  type EventRecord,
  type Events,
  type EventsOptions,
  type StepInput,
} from './index.js';

let dir: string;
let file: string;
let db: Database.Database;
let now: number;
const connections: Database.Database[] = [];

function connect(): Database.Database {
  const connection = new Database(file);
  connection.pragma('journal_mode = WAL');
  connections.push(connection);
  return connection;
}

function open(connection = db, options: EventsOptions = {}): Events {
  return openEvents(connection, { clock: () => new Date(now), ...options });
}

function restart(): Events {
  db.close();
  db = connect();
  return open();
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'events-'));
  file = path.join(dir, 'events.sqlite');
  now = 1_000_000;
  db = connect();
});

afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
  rmSync(dir, { recursive: true, force: true });
});

const change = (data: unknown, key = 'a') => ({ topic: 'change', key, data });

/** A step reaction that records what it handled, in this database. */
function recorder(
  events: Events,
  name = 'record',
  fail?: (n: unknown) => boolean,
) {
  db.exec('CREATE TABLE IF NOT EXISTS seen (reaction TEXT, n)');
  events.react({
    name,
    on: 'change',
    step: ({ cause }) => {
      if (cause.kind !== 'event') return undefined;
      db.prepare('INSERT INTO seen VALUES (?, ?)').run(name, cause.event.data);
      if (fail?.(cause.event.data)) throw new Error('cannot record');
      return undefined;
    },
  });
}
const seen = (name = 'record') =>
  db
    .prepare('SELECT n FROM seen WHERE reaction = ? ORDER BY rowid')
    .pluck()
    .all(name);

describe('recording events', () => {
  it('returns what it stored', () => {
    const { event, duplicate } = open().append(change({ n: 1 }));
    expect(duplicate).toBe(false);
    expect(event).toMatchObject({
      topic: 'change',
      key: 'a',
      data: { n: 1 },
      recordedAt: new Date(now),
    });
  });

  it("commits or rolls back with the caller's transaction", async () => {
    const events = open();
    recorder(events);
    db.exec('CREATE TABLE baseline (v)');
    const observe = (fail: boolean) =>
      db.transaction(() => {
        db.exec("INSERT INTO baseline VALUES ('new')");
        events.append(change(1));
        if (fail) throw new Error('crash');
      });
    expect(observe(true)).toThrow('crash');
    await events.run();
    expect(seen()).toEqual([]);
    expect(db.prepare('SELECT * FROM baseline').all()).toEqual([]);
    observe(false)();
    await events.run();
    expect(seen()).toEqual([1]);
  });

  it('records a dedupe key once per topic, ignoring object key order', () => {
    const events = open();
    const input = {
      ...change({ x: 1, y: [{ p: 1, q: 2 }] }),
      dedupeKey: 'up-1',
    };
    const first = events.append(input);
    const again = events.append({
      ...input,
      data: { y: [{ q: 2, p: 1 }], x: 1 },
    });
    expect(again).toEqual({ event: first.event, duplicate: true });
    expect(events.append({ ...input, topic: 'other' }).duplicate).toBe(false);
  });

  it('refuses a dedupe key reused for different content', async () => {
    const events = open();
    recorder(events);
    events.append({ ...change(1), dedupeKey: 'k' });
    expect(() => events.append({ ...change(2), dedupeKey: 'k' })).toThrow(
      EventConflictError,
    );
    expect(() => events.append({ ...change(1, 'b'), dedupeKey: 'k' })).toThrow(
      EventConflictError,
    );
    await events.run();
    expect(seen()).toEqual([1]);
  });

  it.each([
    ['a BigInt', change({ n: 1n })],
    ['undefined', change(undefined)],
    ['an empty key', change(1, '')],
    ['a lone surrogate', change(1, 'a\uD800')],
  ])('refuses %s', (_name, input) => {
    expect(() => open().append(input)).toThrow(EventDataError);
  });

  it('refuses a database written by a newer release', () => {
    open();
    db.exec('INSERT INTO events_migrations VALUES (999)');
    expect(() => open()).toThrow(/schema version 999/);
  });
});

describe('registering reactions', () => {
  it('starts with the next event, and keeps its place across restarts', async () => {
    let events = open();
    events.append(change(1));
    recorder(events);
    events.append(change(2));
    await events.run();
    expect(seen()).toEqual([2]);
    events = restart();
    events.append(change(3)); // recorded before this process registers it
    recorder(events);
    await events.run();
    expect(seen()).toEqual([2, 3]);
  });

  it('delivers an event recorded by a process that does not know the reaction', async () => {
    const events = open();
    recorder(events);
    open(connect()).append(change(1));
    await events.run();
    expect(seen()).toEqual([1]);
  });

  it('gives each reaction its own copy', async () => {
    const events = open();
    recorder(events, 'one');
    recorder(events, 'two', () => true);
    events.append(change(1));
    await events.run();
    expect(seen('one')).toEqual([1]);
    expect(seen('two')).toEqual([]);
  });

  it('refuses a second registration, and a changed topic', () => {
    const events = open();
    recorder(events);
    expect(() => recorder(events)).toThrow(/already registered/);
    expect(() =>
      open().react({ name: 'record', on: 'other', step: () => undefined }),
    ).toThrow(/is recorded on topic "change"/);
  });
});

describe('steps', () => {
  /** Hold events until 1 second passes without another one. */
  const settle = ({ cause, state, now: at }: StepInput) => {
    const held = (state as number[] | undefined) ?? [];
    return cause.kind === 'wake'
      ? { emit: held.map((n) => ({ topic: 'settled', key: 'a', data: n })) }
      : {
          state: [...held, cause.event.data],
          wakeAt: new Date(at.getTime() + 1_000),
        };
  };
  function settled(events: Events) {
    const out: unknown[] = [];
    events.react({ name: 'settle', on: 'change', step: settle });
    events.react({
      name: 'out',
      on: 'settled',
      step: ({ cause }) => {
        if (cause.kind === 'event') out.push(cause.event.data);
        return undefined;
      },
    });
    return out;
  }

  it('keeps state and a wake time across a restart, with no further event', async () => {
    let events = open();
    settled(events);
    events.append(change(1));
    await events.run();
    now += 500;
    events.append(change(2));
    await events.run();

    events = restart();
    const out = settled(events);
    expect(events.nextRunAt()).toEqual(new Date(1_001_500));
    now = 1_001_499;
    await events.run();
    expect(out).toEqual([]);
    now = 1_001_500;
    await events.run();
    expect(out).toEqual([1, 2]);
    expect(events.nextRunAt()).toBeUndefined();
  });

  it('runs a due wake before an event that is waiting', async () => {
    const events = open();
    const out = settled(events);
    events.append(change(1));
    await events.run();
    now += 1_000;
    events.append(change(2));
    await events.run();
    expect(out).toEqual([1]);
  });

  it('undoes everything a failing step did, then retries in order', async () => {
    const events = open();
    let broken = true;
    recorder(events, 'record', (n) => broken && n === 1);
    for (const input of [change(1), change(2), change(9, 'b')])
      events.append(input);
    const result = await events.run();
    expect(seen()).toEqual([9]); // only its own key waits
    expect(result).toMatchObject({ handled: 1, errors: [{ key: 'a' }] });
    expect(events.blocked()).toEqual([
      {
        reaction: 'record',
        key: 'a',
        status: 'retrying',
        attempts: 1,
        lastError: 'cannot record',
        nextAttemptAt: new Date(now + 1_000),
      },
    ]);
    expect(events.nextRunAt()).toEqual(new Date(now + 1_000));
    broken = false;
    now += 1_000;
    await events.run();
    expect(seen()).toEqual([9, 1, 2]);
    expect(events.blocked()).toEqual([]);
  });

  it('keeps the emitted events out when a later one is invalid', async () => {
    const events = open();
    recorder(events);
    events.react({
      name: 'bad',
      on: 'trigger',
      step: () => ({ emit: [change(1), change(1n)] }),
    });
    events.append({ ...change(0), topic: 'trigger' });
    await events.run();
    expect(seen()).toEqual([]);
    expect(events.blocked()).toHaveLength(1);
  });

  it.each([
    ['returns a promise', () => Promise.resolve({}) as never, /synchronous/],
    [
      'asks to wake now',
      ({ now: at }: StepInput) => ({ wakeAt: at }),
      /not after now/,
    ],
  ])('fails a step that %s', async (_name, step, message) => {
    const events = open();
    events.react({ name: 'bad', on: 'change', step });
    events.append(change(1));
    await events.run();
    expect(events.blocked()[0]?.lastError).toMatch(message);
  });

  it('stops at the run limit instead of looping for ever', async () => {
    const events = open(db, { runLimit: 5 });
    events.react({
      name: 'loop',
      on: 'change',
      step: () => ({ emit: [change(1)] }),
    });
    events.append(change(1));
    expect(await events.run()).toMatchObject({ handled: 5, more: true });
  });
});

describe('failures', () => {
  async function exhaust(events: Events) {
    for (let next = events.nextRunAt(); next; next = events.nextRunAt()) {
      now = next.getTime();
      await events.run();
    }
  }

  it('stops after the last attempt, until it is retried', async () => {
    const events = open();
    let broken = true;
    recorder(events, 'record', () => broken);
    events.append(change(1));
    events.append(change(2));
    await exhaust(events);
    // 1 + 2 + 4 + ... + 64 seconds between 8 attempts.
    expect(now).toBe(1_000_000 + 127_000);
    expect(events.blocked()).toMatchObject([{ status: 'failed', attempts: 8 }]);
    broken = false;
    expect(events.retry('record', 'a')).toBe(true);
    await events.run();
    expect(seen()).toEqual([1, 2]);
    expect(events.retry('record', 'a')).toBe(false);
  });

  it('skips only the event it is stuck on, and keeps the state', async () => {
    const events = open();
    const sums: number[] = [];
    events.react({
      name: 'sum',
      on: 'change',
      step: ({ cause, state }) => {
        const n = cause.kind === 'event' ? (cause.event.data as number) : 0;
        if (n === 2) throw new Error('no');
        const sum = ((state as number | undefined) ?? 0) + n;
        sums.push(sum);
        return { state: sum };
      },
    });
    for (const n of [1, 2, 3]) events.append(change(n));
    await events.run();
    expect(events.skip('sum', 'a')).toBe(true);
    await events.run();
    expect(sums).toEqual([1, 4]);
  });

  it('skips a wake that keeps failing without losing a waiting event', async () => {
    const events = open();
    const handled: unknown[] = [];
    events.react({
      name: 'wake',
      on: 'change',
      step: ({ cause, now: at }) => {
        if (cause.kind === 'wake') throw new Error('no');
        handled.push(cause.event.data);
        return { wakeAt: new Date(at.getTime() + 1_000) };
      },
    });
    events.append(change(1));
    await events.run();
    now += 1_000;
    await events.run();
    events.append(change(2));
    await events.run();
    expect(handled).toEqual([1]);
    events.skip('wake', 'a');
    await events.run();
    expect(handled).toEqual([1, 2]);
  });

  it('does not wait out a retry time the clock has moved away from', async () => {
    const events = open();
    let broken = true;
    recorder(events, 'record', () => broken);
    events.append(change(1));
    await events.run();
    broken = false;
    now -= 86_400_000;
    expect(events.nextRunAt()).toEqual(new Date(now));
    await events.run();
    expect(seen()).toEqual([1]);
  });
});

describe('handoffs', () => {
  it('repeats an attempt with the same delivery id until it is accepted', async () => {
    const events = open();
    const calls: [string, number, EventRecord][] = [];
    events.react({
      name: 'start',
      on: 'change',
      run: async (event, { deliveryId, attempt }) => {
        calls.push([deliveryId, attempt, event]);
        await Promise.resolve();
        if (attempt === 1) throw new Error('busy');
      },
    });
    const { event } = events.append(change({ n: 1 }));
    await events.run();
    now += 1_000;
    await events.run();
    await events.run();
    expect(calls).toEqual([
      [`start:${event.id}`, 1, event],
      [`start:${event.id}`, 2, event],
    ]);
  });

  it('is not started twice by two processes, or before its transaction commits', async () => {
    const events = open();
    const other = open(connect());
    let calls = 0;
    let finish: () => void = () => undefined;
    const reaction = {
      name: 'start',
      on: 'change',
      run: () => {
        calls += 1;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    };
    events.react(reaction);
    other.react(reaction);
    events.append(change(1));
    const running = events.run();
    await other.run();
    expect(calls).toBe(1);
    expect(events.nextRunAt()).toEqual(new Date(now + 60_000));
    finish();
    await running;
    now += 60_000;
    await other.run();
    expect(calls).toBe(1);
  });

  it('repeats an attempt whose lease ran out, and gives up after the last', async () => {
    const events = open();
    let calls = 0;
    const lost = {
      name: 'start',
      on: 'change',
      retry: { maxAttempts: 2 },
      run: () => {
        calls += 1;
        return new Promise<void>(() => undefined); // its process died
      },
    };
    events.react(lost);
    events.append(change(1));
    void events.run();
    now += 60_000;
    void events.run();
    expect(calls).toBe(2);
    now += 60_000;
    await events.run();
    expect(calls).toBe(2);
    expect(events.blocked()).toMatchObject([
      {
        status: 'failed',
        attempts: 2,
        lastError: expect.stringMatching(/did not finish/),
      },
    ]);
  });

  it('ignores a late failure once another attempt owns the event', async () => {
    const events = open();
    const attempts: { resolve: () => void; reject: (e: Error) => void }[] = [];
    events.react({
      name: 'start',
      on: 'change',
      run: () =>
        new Promise<void>((resolve, reject) => {
          attempts.push({ resolve, reject });
        }),
    });
    events.append(change(1));
    const first = events.run();
    now += 60_000;
    const second = events.run();
    attempts[0]?.reject(new Error('late'));
    await first;
    expect(events.blocked()[0]?.lastError).not.toBe('late');
    attempts[1]?.resolve();
    await second;
    expect(events.blocked()).toEqual([]);
    expect(events.nextRunAt()).toBeUndefined();
  });

  it('keeps order within a key and runs other keys alongside', async () => {
    const events = open(db, { handoffConcurrency: 2 });
    const log: string[] = [];
    events.react({
      name: 'start',
      on: 'change',
      run: async (event) => {
        log.push(`+${event.key}${String(event.data)}`);
        await new Promise((resolve) => setImmediate(resolve));
        log.push(`-${event.key}${String(event.data)}`);
      },
    });
    for (const input of [change(1), change(2), change(1, 'b')])
      events.append(input);
    await events.run();
    expect(log.filter((entry) => entry.includes('a'))).toEqual([
      '+a1',
      '-a1',
      '+a2',
      '-a2',
    ]);
    expect(log.indexOf('+b1')).toBeLessThan(log.indexOf('-a1'));
  });
});

/** Each of these once lost, repeated or held up work. */
describe('running under pressure', () => {
  const hang = () => new Promise<void>(() => undefined);

  it('keeps a lease through a small clock correction or a shorter leaseMs', async () => {
    const events = open();
    const other = open(connect());
    let calls = 0;
    let finish: () => void = () => undefined;
    const run = () => {
      calls += 1;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    };
    events.react({ name: 'start', on: 'change', run });
    other.react({ name: 'start', on: 'change', run, leaseMs: 10 });
    events.append(change(1));
    const running = events.run();
    now -= 1_000;
    await other.run();
    expect(calls).toBe(1);
    finish();
    await running;
  });

  it('ignores a lease left far ahead by a clock that moved back', async () => {
    const events = open();
    const calls: number[] = [];
    events.react({
      name: 'start',
      on: 'change',
      run: (_event, { attempt }) => {
        calls.push(attempt);
        return attempt === 1 ? hang() : undefined;
      },
    });
    events.append(change(1));
    void events.run();
    now -= 60_001;
    await events.run();
    expect(calls).toEqual([1, 2]);
  });

  it('stops waiting for a stuck handoff, and runs other work meanwhile', async () => {
    const events = open(db, { handoffConcurrency: 2 });
    recorder(events);
    const log: string[] = [];
    events.react({
      name: 'start',
      on: 'change',
      leaseMs: 200,
      run: ({ key }) => {
        log.push(key);
        if (key === 'b') events.append(change(2, 'd'));
        return key === 'a' ? hang() : undefined;
      },
    });
    for (const key of ['a', 'b', 'c']) events.append(change(1, key));
    const running = events.run();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(log).toEqual(['a', 'b', 'c', 'd']);
    expect(seen()).toEqual([1, 1, 1, 2]);
    expect((await running).errors).toMatchObject([{ key: 'a' }]);
    expect(events.blocked()).toMatchObject([
      { key: 'a', lastError: expect.stringMatching(/did not finish/) },
    ]);
  });

  it('finishes the handoffs it claimed when claiming the next one fails', async () => {
    let failOn = Infinity;
    let claims = 0;
    const flaky: EventDatabase = {
      get inTransaction() {
        return db.inTransaction;
      },
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        const statement = db.prepare(sql);
        if (!/SET attempting = 'event'/.test(sql)) return statement;
        return {
          run: (...params) => {
            if (++claims === failOn) throw new Error('SQLITE_BUSY');
            return statement.run(...params);
          },
          get: (...params) => statement.get(...params),
          all: (...params) => statement.all(...params),
        };
      },
    };
    const events = openEvents(flaky, { clock: () => new Date(now) });
    const log: string[] = [];
    events.react({
      name: 'start',
      on: 'change',
      retry: { maxAttempts: 1 },
      run: ({ key }) => void log.push(key),
    });
    events.append(change(1, 'a'));
    events.append(change(1, 'b'));
    failOn = 2;
    await expect(events.run()).rejects.toThrow('SQLITE_BUSY');
    expect(log).toEqual(['a']);
    now += 60_000;
    await events.run();
    expect(log).toEqual(['a', 'b']);
    expect(events.blocked()).toEqual([]);
  });

  it('refuses a known name registered as the other kind', () => {
    open().react({ name: 'x', on: 'change', step: () => undefined });
    const events = restart();
    expect(() => {
      events.react({ name: 'x', on: 'change', run: () => undefined });
    }).toThrow(/recorded as a step, not a handoff/);
  });

  it('keeps its place when another process prunes the topic first', async () => {
    const otherDb = connect();
    const other = open(otherDb);
    let armed = false;
    const racing: EventDatabase = {
      get inTransaction() {
        return db.inTransaction;
      },
      exec: (sql) => {
        if (armed && sql === 'BEGIN IMMEDIATE') {
          armed = false;
          // Everything the other process does here is synchronous.
          void other.run();
          other.prune({ topic: 'change', settledBefore: new Date(now + 1) });
        }
        return db.exec(sql);
      },
      prepare: (sql) => db.prepare(sql),
    };
    const events = openEvents(racing, { clock: () => new Date(now) });
    const step = () => undefined;
    events.react({ name: 'x', on: 'change', step });
    other.react({ name: 'x', on: 'change', step });
    events.append(change(1));
    armed = true;
    await expect(events.run()).resolves.toMatchObject({ handled: 0 });
    expect(armed).toBe(false);
    events.append(change(2));
    await expect(events.run()).resolves.toMatchObject({ handled: 1 });
  });

  it('hands nothing off from a transaction opened while it waits', async () => {
    const events = open();
    const ids: string[] = [];
    let finish: () => void = () => undefined;
    events.react({
      name: 'start',
      on: 'change',
      run: ({ data }, { deliveryId, attempt }) => {
        ids.push(`${String(data)} ${deliveryId}`);
        if (attempt > 1) return undefined;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    });
    events.append(change(1));
    const running = events.run();
    db.exec('BEGIN');
    events.append(change(2, 'b'));
    finish();
    await expect(running).rejects.toThrow(/transaction is open/);
    db.exec('ROLLBACK');
    now += 60_000;
    await events.run();
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  it('runs handoffs even while steps feed each other without end', async () => {
    const events = open(db, { runLimit: 5 });
    events.react({
      name: 'loop',
      on: 'loop',
      step: () => ({ emit: [{ topic: 'loop', key: 'k', data: 0 }] }),
    });
    let calls = 0;
    events.react({ name: 'start', on: 'change', run: () => void calls++ });
    events.append({ topic: 'loop', key: 'k', data: 0 });
    events.append(change(1));
    expect((await events.run()).more).toBe(true);
    expect(calls).toBe(1);
  });

  it('gives every key and reaction a turn when handoffs feed each other', async () => {
    const events = open(db, { runLimit: 2, handoffConcurrency: 1 });
    const log: string[] = [];
    events.react({
      name: 'loop',
      on: 'loop',
      run: ({ key }) => {
        log.push(key);
        if (key === 'a') events.append({ topic: 'loop', key, data: 0 });
      },
    });
    events.react({
      name: 'start',
      on: 'change',
      run: () => void log.push('start'),
    });
    for (const key of ['a', 'b'])
      events.append({ topic: 'loop', key, data: 0 });
    events.append(change(1));
    await events.run();
    await events.run();
    expect(log).toEqual(expect.arrayContaining(['a', 'b', 'start']));
  });

  it('retries a step that caught an error which ended its transaction', async () => {
    const events = open();
    db.exec('CREATE TABLE once (n UNIQUE)');
    db.exec('INSERT INTO once VALUES (1)');
    let broken = true;
    events.react({
      name: 'x',
      on: 'change',
      step: () => {
        try {
          if (broken) db.exec('INSERT OR ROLLBACK INTO once VALUES (1)');
        } catch {
          // The step carries on, unaware that its writes are gone.
        }
        return { emit: [{ topic: 'out', key: 'a', data: 1 }] };
      },
    });
    const emitted = () =>
      db.prepare("SELECT count(*) FROM events_log WHERE topic = 'out'").pluck();
    events.append(change(1));
    expect((await events.run()).errors).toHaveLength(1);
    expect(emitted().get()).toBe(0);
    broken = false;
    now += 1_000;
    await events.run();
    expect(emitted().get()).toBe(1);
  });

  it('reports a reaction that another process forgot', async () => {
    const events = open();
    recorder(events);
    open(connect()).forget('record');
    events.append(change(1));
    expect(events.nextRunAt()).toEqual(new Date(now));
    await expect(events.run()).rejects.toThrow(/was forgotten/);
    recorder(events);
    events.append(change(2));
    await events.run();
    expect(seen()).toEqual([2]);
  });

  it('refuses to register inside a transaction that could roll back', () => {
    const events = open();
    expect(() => {
      db.transaction(() => {
        events.react({ name: 'x', on: 'change', step: () => undefined });
      })();
    }).toThrow(/inside a transaction/);
  });

  it('claims nothing inside a transaction that a handoff opened', async () => {
    const events = open();
    const calls: unknown[] = [];
    events.react({
      name: 'start',
      on: 'change',
      run: async ({ key, data }) => {
        calls.push(data);
        if (key !== 'a') return;
        db.exec('BEGIN');
        events.append(change('uncommitted', 'z'));
        await Promise.resolve();
        db.exec('ROLLBACK');
      },
    });
    events.append(change(1, 'a'));
    events.append(change(2, 'b'));
    await expect(events.run()).rejects.toThrow(/transaction is open/);
    expect(calls).toEqual([1]);
  });

  it('does not act for a reaction another process replaced', async () => {
    const events = open();
    const other = open(connect());
    const handled: unknown[] = [];
    const step = ({ cause }: StepInput) => {
      if (cause.kind === 'event') handled.push(cause.event.topic);
      return undefined;
    };
    events.react({ name: 'x', on: 'change', step });
    other.forget('x');
    other.react({ name: 'x', on: 'new', step });
    other.append({ topic: 'new', key: 'a', data: 1 });
    other.append(change(1));
    await expect(events.run()).rejects.toThrow(/was forgotten/);
    await other.run();
    expect(handled).toEqual(['new']);
  });

  it('refuses to forget inside a transaction that could roll back', () => {
    const events = open();
    recorder(events);
    expect(() => {
      db.transaction(() => {
        events.forget('record');
      })();
    }).toThrow(/inside a transaction/);
  });

  it('refuses append from a step whose transaction has ended', async () => {
    const events = open();
    db.exec('CREATE TABLE once (n UNIQUE)');
    db.exec('INSERT INTO once VALUES (1)');
    events.react({
      name: 'x',
      on: 'change',
      step: () => {
        try {
          db.exec('INSERT OR ROLLBACK INTO once VALUES (1)');
        } catch {
          events.append({ topic: 'out', key: 'a', data: 1 });
        }
        return undefined;
      },
    });
    events.append(change(1));
    expect((await events.run()).errors).toHaveLength(1);
    expect(
      db
        .prepare("SELECT count(*) FROM events_log WHERE topic = 'out'")
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('lets a step change the dates it was given', async () => {
    const events = open();
    let wakes = 0;
    events.react({
      name: 'x',
      on: 'change',
      step: ({ cause, now: time }) => {
        if (cause.kind === 'wake') {
          wakes += 1;
          cause.dueAt.setTime(0);
          throw new Error('wake failed');
        }
        time.setTime(time.getTime() + 10);
        return { wakeAt: time };
      },
    });
    events.append(change(1));
    expect((await events.run()).errors).toEqual([]);
    now += 10;
    await events.run();
    expect(wakes).toBe(1);
    expect(events.blocked()).toMatchObject([{ status: 'retrying' }]);
  });

  it('gives every step key a turn when other keys stay busy', async () => {
    const events = open(db, { runLimit: 2 });
    const handled: string[] = [];
    events.react({
      name: 'x',
      on: 'change',
      step: ({ key }) => {
        handled.push(key);
        return key === 'z' ? undefined : { emit: [change(1, key)] };
      },
    });
    for (const key of ['a', 'b', 'z']) events.append(change(1, key));
    await events.run();
    await events.run();
    expect(handled).toContain('z');
  });

  it('records a failure whose message is not text', async () => {
    const events = open();
    events.react({
      name: 'x',
      on: 'change',
      step: () => {
        throw Object.assign(new Error('x'), { message: { code: 7 } });
      },
    });
    events.append(change(1));
    expect((await events.run()).errors).toHaveLength(1);
    expect(events.blocked()).toHaveLength(1);
  });

  it('counts retention from the last finish, even after a forget', async () => {
    const events = open();
    let broken = true;
    recorder(events, 'late', () => broken);
    recorder(events, 'stuck', () => true);
    events.append(change(1));
    await events.run();
    now += 10_000;
    broken = false;
    await events.run();
    events.forget('stuck');
    const prune = (time: number) =>
      events.prune({ topic: 'change', settledBefore: new Date(time) });
    expect(prune(now)).toBe(0);
    expect(prune(now + 1)).toBe(1);
  });
});

describe('removing', () => {
  it('prunes only events every reaction finished long enough ago', async () => {
    const events = open();
    recorder(events, 'fast');
    let broken = true;
    recorder(events, 'slow', () => broken);
    events.append(change(1));
    await events.run();
    const prune = (time: number) =>
      events.prune({ topic: 'change', settledBefore: new Date(time) });
    now += 1_000;
    expect(prune(now)).toBe(0);
    broken = false;
    await events.run(); // settles at `now`
    expect(prune(now)).toBe(0);
    expect(prune(now + 1)).toBe(1);
  });

  it('does not prune an event a registered reaction has not queued yet', () => {
    const events = open();
    recorder(events);
    events.append(change(1));
    const later = new Date(now + 1);
    expect(events.prune({ topic: 'change', settledBefore: later })).toBe(0);
    events.forget('record');
    expect(events.prune({ topic: 'change', settledBefore: later })).toBe(1);
  });

  it('forgets a reaction, so the same name starts fresh', async () => {
    const events = open();
    recorder(events, 'record', () => true);
    events.append(change(1));
    await events.run();
    events.forget('record');
    expect(events.blocked()).toEqual([]);
    recorder(events);
    events.append(change(2));
    await events.run();
    expect(seen()).toEqual([2]);
  });
});
