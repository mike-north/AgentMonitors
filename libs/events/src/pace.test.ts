import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  advancePace,
  openEvents,
  pace,
  type PaceArrival,
  type PaceState,
  type Pacing,
} from './index.js';

const debounce: Pacing = { kind: 'debounce', ms: 10 };
const throttle: Pacing = { kind: 'throttle', ms: 10 };
const immediate: Pacing = { kind: 'immediate' };
const at = (ms: number) => new Date(ms);

/** Pass strings through one key; each call is `[time, ...arrivals]`. */
function advance(
  state: PaceState<string>,
  now: number,
  arrivals: PaceArrival<string>[] = [],
  options = {},
) {
  const result = advancePace(state, arrivals, { now: at(now), ...options });
  return {
    ...result,
    sent: result.settled
      .filter(({ outcome }) => outcome === 'sent')
      .map(({ item }) => item),
  };
}

describe('advancePace', () => {
  it('holds a debounced batch until it has been quiet for long enough', () => {
    const first = advance({}, 0, [{ item: 'a', pacing: debounce }]);
    expect(first.sent).toEqual([]);
    const second = advance(first.state, 6, [{ item: 'b', pacing: debounce }]);
    expect(second.state.held).toEqual({ items: ['a', 'b'], dueAt: 16 });
    expect(advance(second.state, 15).sent).toEqual([]);
    const done = advance(second.state, 16);
    expect(done.sent).toEqual(['a', 'b']);
    expect(done.state).toEqual({});
  });

  it('counts a debounce from when the item was received, and never shortens it', () => {
    const { state } = advance({}, 0, [{ item: 'a', pacing: debounce }], {
      receivedAt: at(5),
    });
    expect(state.held?.dueAt).toBe(15);
    const late = advance(state, 6, [{ item: 'b', pacing: debounce }], {
      receivedAt: at(1),
    });
    expect(late.state.held?.dueAt).toBe(15);
  });

  it('sends a batch that is due before the item that has just arrived', () => {
    const { state } = advance({}, 0, [{ item: 'a', pacing: debounce }]);
    const next = advance(state, 10, [{ item: 'b', pacing: debounce }]);
    expect(next.sent).toEqual(['a']);
    expect(next.state.held?.items).toEqual(['b']);
  });

  it('throttles by dropping, and drops without extending the quiet time', () => {
    const first = advance({}, 0, [
      { item: 'a', pacing: throttle },
      { item: 'b', pacing: throttle },
    ]);
    expect(first).toMatchObject({ sent: ['a'], dropped: ['b'] });
    const quiet = advance(first.state, 9, [{ item: 'c', pacing: throttle }]);
    expect(quiet).toMatchObject({ sent: [], dropped: ['c'] });
    const open = advance(quiet.state, 10, [{ item: 'd', pacing: throttle }]);
    expect(open).toMatchObject({ sent: ['d'], state: { quietUntil: 20 } });
  });

  it('keeps a rollup batch until its time', () => {
    const rollup: Pacing = { kind: 'rollup', until: at(100) };
    const { state } = advance({}, 0, [{ item: 'a', pacing: rollup }]);
    const more = advance(state, 99, [{ item: 'b', pacing: rollup }]);
    expect(more.sent).toEqual([]);
    expect(advance(more.state, 100).sent).toEqual(['a', 'b']);
  });

  it.each([
    ['an immediate item', { item: 'b', pacing: immediate }],
    ['a throttled item that passes', { item: 'b', pacing: throttle }],
    ['a flush', { item: 'b', pacing: debounce, flush: true }],
  ])('sends the held batch before %s', (_name, arrival) => {
    const { state } = advance({}, 0, [{ item: 'a', pacing: debounce }]);
    const next = advance(state, 1, [arrival]);
    expect(next.sent).toEqual(['a', 'b']);
    expect(next.state.held).toBeUndefined();
  });

  it('holds an item marked flush when there is nothing to flush', () => {
    const { sent, state } = advance({}, 0, [
      { item: 'a', pacing: debounce, flush: true },
    ]);
    expect(sent).toEqual([]);
    expect(state.held?.items).toEqual(['a']);
  });

  it('releases everything on request, new arrivals included', () => {
    const { state } = advance({}, 0, [{ item: 'a', pacing: debounce }]);
    const next = advance(state, 1, [{ item: 'b', pacing: debounce }], {
      release: true,
    });
    expect(next.sent).toEqual(['a', 'b']);
    expect(next.state).toEqual({});
  });

  it('reports an item it cannot hold at its place in the order', () => {
    const { settled, state } = advance(
      {},
      0,
      [
        { item: 'a', pacing: debounce },
        { item: 'bad', pacing: debounce },
        { item: 'b', pacing: debounce },
        { item: 'c', pacing: immediate },
        { item: 'd', pacing: debounce },
        { item: 'bad', pacing: debounce },
      ],
      { canHold: (item: string) => item !== 'bad' },
    );
    expect(settled.map(({ item, outcome }) => `${item} ${outcome}`)).toEqual([
      'a sent',
      'bad refused',
      'b sent',
      'c sent',
      'bad refused',
    ]);
    expect(state.held?.items).toEqual(['d']);
  });
});

describe('pace', () => {
  function setup(pacing: (data: unknown) => Pacing) {
    const db = new Database(':memory:');
    let now = 1_000;
    const sent: unknown[] = [];
    /** A new process on the same data. */
    const start = () => {
      const events = openEvents(db, { clock: () => at(now) });
      events.react({
        name: 'pace',
        on: 'seen',
        step: pace({ to: 'paced', pacing: ({ data }) => pacing(data) }),
      });
      events.react({
        name: 'record',
        on: 'paced',
        step: ({ key, cause }) => {
          if (cause.kind === 'event') sent.push([key, cause.event.data]);
          return undefined;
        },
      });
      return events;
    };
    const idleKeys = () =>
      db.prepare('SELECT count(*) FROM events_keys').pluck().get() === 0;
    return { start, sent, idleKeys, advanceTo: (ms: number) => (now = ms) };
  }

  it('sends a debounced batch after a restart, with no new event', async () => {
    const { start, sent, idleKeys, advanceTo } = setup(() => debounce);
    const events = start();
    events.append({ topic: 'seen', key: 'k', data: 1 });
    events.append({ topic: 'seen', key: 'k', data: 2 });
    await events.run();
    expect(sent).toEqual([]);
    const restarted = start();
    expect(restarted.nextRunAt()).toEqual(at(1_010));
    advanceTo(1_010);
    await restarted.run();
    expect(sent).toEqual([
      ['k', 1],
      ['k', 2],
    ]);
    expect(idleKeys()).toBe(true);
  });

  it('paces each key on its own, and forgets a key once it is quiet', async () => {
    const { start, sent, idleKeys, advanceTo } = setup(() => throttle);
    const events = start();
    for (const [key, data] of [
      ['a', 1],
      ['a', 2],
      ['b', 3],
    ] as const)
      events.append({ topic: 'seen', key, data });
    await events.run();
    expect(sent).toEqual([
      ['a', 1],
      ['b', 3],
    ]);
    expect(idleKeys()).toBe(false);
    advanceTo(1_010);
    await events.run();
    expect(idleKeys()).toBe(true);
    expect(events.nextRunAt()).toBeUndefined();
  });

  it('keeps a quiet time its own length when the clock moves back', async () => {
    const { start, sent, advanceTo } = setup(() => throttle);
    const events = start();
    advanceTo(90_000);
    events.append({ topic: 'seen', key: 'k', data: 1 });
    await events.run();
    advanceTo(1_000);
    events.append({ topic: 'seen', key: 'k', data: 2 });
    await events.run();
    advanceTo(1_010);
    events.append({ topic: 'seen', key: 'k', data: 3 });
    await events.run();
    expect(sent).toEqual([
      ['k', 1],
      ['k', 3],
    ]);
  });

  it.each(['debounce', 'throttle'] as const)(
    'wakes on time for a %s of a fraction of a millisecond',
    async (kind) => {
      const { start, sent, idleKeys, advanceTo } = setup(() => ({
        kind,
        ms: 0.5,
      }));
      const events = start();
      events.append({ topic: 'seen', key: 'k', data: 1 });
      expect((await events.run()).errors).toEqual([]);
      advanceTo(events.nextRunAt()?.getTime() ?? 0);
      expect((await events.run()).errors).toEqual([]);
      expect(sent).toEqual([['k', 1]]);
      expect(idleKeys()).toBe(true);
    },
  );

  it('sends at once when the wait is already over', async () => {
    const { start, sent, idleKeys } = setup((data) =>
      data === 1
        ? { kind: 'debounce', ms: 0 }
        : { kind: 'rollup', until: at(500) },
    );
    const events = start();
    events.append({ topic: 'seen', key: 'k', data: 1 });
    events.append({ topic: 'seen', key: 'k', data: 2 });
    expect((await events.run()).errors).toEqual([]);
    expect(sent).toEqual([
      ['k', 1],
      ['k', 2],
    ]);
    expect(idleKeys()).toBe(true);
  });
});
