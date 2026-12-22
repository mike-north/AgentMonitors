/** Stored instants and deadlines after the system clock steps back (002 §2.1, issue #885). */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { SourceRegistry } from '../observation/registry.js';
import type { Observation } from '../observation/types.js';
import { createDb } from '../storage/db.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';
import { storeWriter } from './store-writer.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

let workspace: string;
let monitors: string;

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), 'clock-step-back-'));
  monitors = path.join(workspace, 'monitors');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-01T09:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

function define(frontmatter: string): void {
  const directory = path.join(monitors, 'm');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'MONITOR.md'),
    `---\nwatch:\n  type: fixture\n${frontmatter}---\nReport changes.\n`,
  );
}

/** Open the runtime on the workspace database, as a daemon start does. */
function open(poll: () => Observation[] | Promise<Observation[]> = () => []) {
  const observe = vi.fn(async () => ({ observations: await poll() }));
  const registry = new SourceRegistry();
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    observe,
  });
  const store = new RuntimeStore(createDb(path.join(workspace, 'runtime.db')));
  const runtime = new AgentMonitorRuntime(store, registry, [claudeCodeAdapter]);
  const tick = () => runtime.tick(monitors, workspace);
  return { observe, runtime, store, tick };
}

/** Report `title` on the first poll only. */
function once(title: string): () => Observation[] {
  const polls = [[{ title }]];
  return () => polls.shift() ?? [];
}

const stepClock = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe('acquisition after the clock steps back', () => {
  it('keeps an interval monitor on its interval', async () => {
    define('cadence:\n  interval: 30s\n');
    const { observe, tick } = open();
    await tick();
    stepClock(-7 * HOUR);

    await tick();
    expect(observe).toHaveBeenCalledTimes(2);
    stepClock(29_999);
    expect((await tick()).skippedMonitors).toEqual([
      { monitorId: 'm', nextDueAt: new Date('2026-06-01T02:00:30Z') },
    ]);
    stepClock(1);
    await tick();
    expect(observe).toHaveBeenCalledTimes(3);
  });

  it('keeps a long interval through ordinary time and a correction it can absorb', async () => {
    define('cadence:\n  interval: 720h\n');
    const { observe, tick } = open();
    await tick();
    stepClock(-SECOND);
    await tick();
    stepClock(SECOND + 720 * HOUR - 1);
    await tick();
    expect(observe).toHaveBeenCalledOnce();
    stepClock(1);
    await tick();
    expect(observe).toHaveBeenCalledTimes(2);
  });

  it('keeps a cron monitor on its schedule', async () => {
    define("cadence:\n  cron: '* * * * *'\n");
    const { observe, tick } = open();
    await tick();
    stepClock(-7 * HOUR);
    for (let minute = 0; minute < 3; minute++) {
      await tick();
      await tick();
      stepClock(MINUTE);
    }
    expect(observe).toHaveBeenCalledTimes(4);
  });

  it('does not repeat a cron minute after a small correction', async () => {
    define("cadence:\n  cron: '* * * * *'\n");
    const { observe, tick } = open();
    await tick();
    stepClock(-5 * SECOND);
    await tick();
    expect(observe).toHaveBeenCalledOnce();
  });

  it('does not repeat a daily cron minute reached again after the step', async () => {
    define("cadence:\n  cron: '0 9 * * *'\n");
    const { observe, tick } = open();
    await tick();
    stepClock(-10 * MINUTE);
    await tick();
    stepClock(10 * MINUTE + 30 * SECOND);
    await tick();
    expect(observe).toHaveBeenCalledOnce();
  });
});

describe('notify deadlines after the clock steps back', () => {
  it.each([
    ['the default settle', 'urgency: high\n', 15 * SECOND],
    [
      'an explicit debounce',
      'notify:\n  strategy: debounce\n  settle-for: 10m\n',
      10 * MINUTE,
    ],
  ])(
    'releases a batch held for %s one window after the step',
    async (_name, notify, settleMs) => {
      // The hold must release on a check that acquires nothing.
      define(`cadence:\n  interval: 24h\n${notify}`);
      const before = open(once('held'));
      await before.tick();
      stepClock(-7 * HOUR);
      await before.tick();

      // The capped deadline is stored: later checks and a restart keep it.
      stepClock(settleMs - 1);
      const { tick } = open();
      expect((await tick()).emittedEventIds).toEqual([]);
      stepClock(1);
      expect((await tick()).emittedEventIds).toHaveLength(1);
    },
  );

  it('ends throttle suppression one window after the step', async () => {
    define('cadence:\n  interval: 0s\nnotify:\n  strategy: throttle\n  suppress-for: 10m\n');
    const { tick } = open(() => [{ title: 'change' }]);
    expect((await tick()).emittedEventIds).toHaveLength(1);
    stepClock(-7 * HOUR);
    expect((await tick()).emittedEventIds).toEqual([]);
    stepClock(10 * MINUTE - 1);
    expect((await tick()).emittedEventIds).toEqual([]);
    stepClock(1);
    expect((await tick()).emittedEventIds).toHaveLength(1);
  });

  it('counts throttle suppression from the step, not from the next cron poll', async () => {
    define("cadence:\n  cron: '0 * * * *'\nnotify:\n  strategy: throttle\n  suppress-for: 30m\n");
    const { tick } = open(() => [{ title: 'change' }]);
    expect((await tick()).emittedEventIds).toHaveLength(1);
    vi.setSystemTime(new Date('2026-06-01T02:10:00Z'));
    await tick();
    vi.setSystemTime(new Date('2026-06-01T03:00:00Z'));
    expect((await tick()).emittedEventIds).toHaveLength(1);
  });

  it('flushes a rollup at the next window', async () => {
    define("cadence:\n  interval: 24h\nnotify:\n  strategy: rollup\n  window: '0 * * * *'\n");
    const { tick } = open(() => [{ title: 'change' }]);
    vi.setSystemTime(new Date('2026-06-01T08:59:00Z'));
    await tick();
    vi.setSystemTime(new Date('2026-06-01T09:00:00Z'));
    expect((await tick()).emittedEventIds).toHaveLength(1);
    vi.setSystemTime(new Date('2026-06-01T01:59:00Z'));
    await tick();
    vi.setSystemTime(new Date('2026-06-01T02:00:00Z'));
    expect((await tick()).emittedEventIds).toHaveLength(1);
  });
});

it('attempts a retained retry without waiting for the clock to catch up', async () => {
  // Retry envelopes accept only genuine Date values, so this test uses the real
  // clock and moves the stored deadline ahead instead of the clock back.
  vi.useRealTimers();
  define('cadence:\n  interval: 24h\n');
  const { store, tick } = open(once('retained'));
  const db = storeWriter(store);
  const moveDeadline = (seconds: number) =>
    db
      .prepare(
        'UPDATE materialization_retry_outbox SET next_attempt_at = CAST(? AS INTEGER)',
      )
      .run(Date.now() / SECOND + seconds).changes;
  db.exec(
    "CREATE TRIGGER fault BEFORE INSERT ON monitor_events BEGIN SELECT RAISE(ABORT, 'fault'); END",
  );
  await tick();
  // The second attempt's backoff is five seconds; four remaining is ordinary.
  expect(moveDeadline(-1)).toBe(1);
  await tick();
  db.exec('DROP TRIGGER fault');
  moveDeadline(4);
  expect((await tick()).emittedEventIds).toEqual([]);

  moveDeadline((7 * HOUR) / SECOND);
  expect((await tick()).emittedEventIds).toHaveLength(1);
});

it('delivers a high event acquired before the step', async () => {
  define('cadence:\n  interval: 24h\nurgency: high\n');
  const { runtime, tick } = open(once('held'));
  const session = runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: 'clock-step-back',
      workspacePath: workspace,
    }),
  );
  await tick();
  stepClock(15 * SECOND);
  await tick();
  stepClock(-7 * HOUR);
  expect(
    runtime.claimDelivery(session.id, 'turn-interruptible')?.events,
  ).toHaveLength(1);
});

describe('event order after the clock steps back', () => {
  const observed = (state: string): Observation => ({
    title: state,
    objectKey: 'o',
    snapshotText: state,
  });
  const times = (store: RuntimeStore) =>
    store
      .listEvents()
      .map(({ title, createdAt }) => [title, createdAt.toISOString()]);

  /** A monitor of one object whose next poll reports the queued state. */
  function watchObject(frontmatter: string) {
    define(`cadence:\n  interval: 30s\n${frontmatter}`);
    let next: string | undefined;
    let pollMs = 0;
    const connect = () =>
      open(() => {
        const state = next;
        next = undefined;
        stepClock(pollMs);
        pollMs = 0;
        return state === undefined ? [] : [observed(state)];
      });
    let daemon = connect();
    const { store } = daemon;
    const tick = () => daemon.tick();
    const { id } = daemon.runtime.openSession(
      claudeCodeAdapter.createSessionInput({
        hostSessionId: 'clock-step-order',
        workspacePath: workspace,
      }),
    );
    return {
      store,
      tick,
      restart: () => {
        daemon = connect();
      },
      /** Observe `state` in a poll that takes `durationMs`. */
      poll: async (state: string, durationMs = 0) => {
        next = state;
        pollMs = durationMs;
        await tick();
        expect(next).toBeUndefined();
      },
      claim: () =>
        daemon.runtime
          .claimDelivery(id, 'turn-interruptible')
          ?.events.map(({ title, diffText }) => [title, diffText]),
    };
  }
  const settle = async (tick: () => Promise<unknown>) => {
    stepClock(16 * SECOND);
    await tick();
  };

  it.each([-5 * SECOND, -7 * HOUR])(
    'delivers the newest state of a net monitor after a step of %d ms',
    async (step) => {
      const { tick, poll, claim } = watchObject(
        'urgency: high\nbaseline-strategy: net\n',
      );
      await poll('v0');
      await settle(tick);
      expect(claim()).toEqual([['v0', undefined]]);
      stepClock(30 * SECOND);
      await poll('v1');
      await settle(tick);
      stepClock(step - 16 * SECOND);
      await poll('v2');
      await settle(tick);
      stepClock(20 * SECOND);
      expect(claim()).toEqual([['v2', '- 1: v0\n+ 1: v2']]);

      // The claim moved the cursor, so the next delta starts from v2.
      await poll('v3');
      await settle(tick);
      stepClock(20 * SECOND);
      expect(claim()).toEqual([['v3', '- 1: v2\n+ 1: v3']]);
    },
  );

  it('keeps arrival order when one held batch spans the step', async () => {
    const { tick, poll, claim } = watchObject(
      'urgency: high\nbaseline-strategy: net\n',
    );
    await poll('v0');
    await settle(tick);
    claim();
    stepClock(30 * SECOND);
    await poll('v1');
    stepClock(-3 * SECOND);
    await poll('v2');
    await settle(tick);
    stepClock(20 * SECOND);
    expect(claim()).toEqual([['v2', '- 1: v0\n+ 1: v2']]);
  });

  it('keeps arrival order when a policy edit drains a batch that spans the step', async () => {
    const hold = (settleFor: string) =>
      `urgency: normal\nnotify:\n  strategy: debounce\n  settle-for: ${settleFor}\n`;
    const { store, tick, poll } = watchObject(hold('10m'));
    await poll('v1');
    stepClock(-7 * HOUR);
    await poll('v2');
    define(`cadence:\n  interval: 30s\n${hold('20m')}`);
    await tick();
    expect(store.listEvents().map(({ title }) => title)).toEqual(['v2', 'v1']);
    expect(store.latestSnapshot('m', 'o', workspace)?.content).toBe('v2');
  });

  describe.each(['net', 'incremental'])('with a %s baseline', (baseline) => {
    const V1 = ['v1', '- 1: v0\n+ 1: v1'];
    const expected =
      baseline === 'net'
        ? [['v2', '- 1: v0\n+ 1: v2']]
        : [V1, ['v2', '- 1: v1\n+ 1: v2']];

    it.each([
      { step: 5, duration: 0, restart: false },
      { step: 5, duration: 8, restart: false },
      { step: 20, duration: 0, restart: false },
      { step: 20, duration: 15, restart: false },
      { step: 20, duration: 25, restart: false },
      { step: 5, duration: 8, restart: true },
      { step: 20, duration: 25, restart: true },
    ])(
      'delivers the newest state last: step $step s, poll $duration s, restart while held $restart',
      async ({ step, duration, restart: restarts }) => {
        const { store, tick, poll, claim, restart } = watchObject(
          `urgency: high\nbaseline-strategy: ${baseline}\n`,
        );
        await poll('v0');
        await settle(tick);
        stepClock(5 * SECOND);
        expect(claim()).toEqual([['v0', undefined]]);

        stepClock(30 * SECOND);
        const v1At = new Date().toISOString();
        await poll('v1');
        // v1's attempt is now in the future, so the next check polls.
        stepClock(-step * SECOND);
        await poll('v2', duration * SECOND);
        if (restarts) restart();

        // The hold ends one settle after the source returned, by the real clock.
        const { notifyState } = store.getMonitorState('m', workspace);
        expect(notifyState.pendingDebounce?.dueAt).toBe(
          new Date(Date.now() + 15 * SECOND).toISOString(),
        );
        for (let second = 0; second < 40; second++) {
          stepClock(SECOND);
          await tick();
        }
        expect(claim()).toEqual(expected);
        expect(claim()).toBeUndefined();
        expect(times(store).slice(0, 2)).toEqual([
          ['v2', v1At],
          ['v1', v1At],
        ]);
      },
    );
  });

  it('stores the start of each slow poll when the clock did not step', async () => {
    const { store, tick, poll } = watchObject('urgency: normal\n');
    await poll('v1', 8 * SECOND);
    stepClock(30 * SECOND);
    await poll('v2', 25 * SECOND);
    await tick();
    expect(times(store)).toEqual([
      ['v2', '2026-06-01T09:00:38.000Z'],
      ['v1', '2026-06-01T09:00:00.000Z'],
    ]);
  });

  it('orders by the newest earlier event, not only the last one stored', async () => {
    const { store, poll } = watchObject('urgency: normal\n');
    await poll('newer');
    const [newer] = store.listEvents();
    if (!newer) throw new Error('Expected an event');
    const { id: _id, ...late } = newer;
    store.insertEvent({
      ...late,
      title: 'late',
      createdAt: new Date(Date.now() - MINUTE),
    });
    stepClock(-5 * SECOND);
    await poll('v2', 8 * SECOND);
    expect(times(store)).toEqual([
      ['v2', '2026-06-01T09:00:00.000Z'],
      ['newer', '2026-06-01T09:00:00.000Z'],
      ['late', '2026-06-01T08:59:00.000Z'],
    ]);
  });

  it('keeps the order of an observation retained for a retry', async () => {
    // Retry envelopes need genuine Date values (see above), so this test moves
    // the first event ahead instead of the clock back, and really waits.
    vi.useRealTimers();
    define('cadence:\n  interval: 0s\nurgency: normal\n');
    let aheadMs = 0;
    const polls = [
      () => [observed('v1')],
      async () => {
        // Return after v1's time, so only the poll's start precedes it.
        while (Date.now() <= aheadMs)
          await new Promise((resolve) => setTimeout(resolve, 20));
        return [observed('v2')];
      },
    ];
    const poll = () => polls.shift()?.() ?? [];
    const { store, tick } = open(poll);
    await tick();
    const db = storeWriter(store);
    aheadMs = (Math.floor(Date.now() / SECOND) + 1) * SECOND;
    db.prepare('UPDATE monitor_events SET created_at = CAST(? AS INTEGER)').run(
      aheadMs / SECOND,
    );
    db.exec(
      "CREATE TRIGGER fault BEFORE INSERT ON monitor_events BEGIN SELECT RAISE(ABORT, 'fault'); END",
    );
    await tick();
    expect(store.listEvents()).toHaveLength(1);
    db.exec(
      'DROP TRIGGER fault; UPDATE materialization_retry_outbox SET next_attempt_at = 0',
    );
    await open(poll).tick();
    const at = new Date(aheadMs).toISOString();
    expect(times(store)).toEqual([
      ['v2', at],
      ['v1', at],
    ]);
  });

  describe('with a watched monitor', () => {
    /** Watch one object; `send` yields a state once the source is pulled. */
    async function watched(frontmatter = 'urgency: normal\n') {
      define(frontmatter);
      const waiting: ((state: string) => void)[] = [];
      const registry = new SourceRegistry();
      registry.register({
        name: 'fixture',
        scopeSchema: { type: 'object' },
        observe: () => Promise.resolve({ observations: [] }),
        async *watch(_config, { signal }) {
          while (!signal?.aborted) {
            const state = await new Promise<string>((resolve) => {
              waiting.push(resolve);
              signal?.addEventListener('abort', () => {
                resolve('stopped');
              });
            });
            yield { observations: [observed(state)] };
          }
        },
      });
      const store = new RuntimeStore(
        createDb(path.join(workspace, 'watch.db')),
      );
      const runtime = new AgentMonitorRuntime(store, registry, []);
      const handle = await runtime.watchMonitors(monitors, workspace);
      const send = async (state: string) => {
        await vi.waitFor(() => {
          expect(waiting).toHaveLength(1);
        });
        waiting.shift()?.(state);
      };
      const stored = (count: number) =>
        vi.waitFor(() => {
          expect(store.listEvents()).toHaveLength(count);
        });
      const tick = () => runtime.tick(monitors, workspace);
      return { store, handle, send, stored, tick };
    }

    it('keeps the newest state last', async () => {
      const { store, handle, send, stored } = await watched();
      try {
        await send('v1');
        await stored(1);
        stepClock(-5 * SECOND);
        await send('v2');
        await stored(2);
        expect(
          store
            .listEvents()
            .map(({ title, createdAt, acquiredAt }) => [
              title,
              createdAt.toISOString(),
              acquiredAt?.toISOString().slice(0, 19),
            ]),
        ).toEqual([
          ['v2', '2026-06-01T09:00:00.000Z', '2026-06-01T08:59:55'],
          ['v1', '2026-06-01T09:00:00.000Z', undefined],
        ]);
      } finally {
        await handle.stop();
      }
    });

    it('orders a new state after one retained while the source was pulled', async () => {
      // Real dates, as above: the retained state moves ahead of the clock.
      vi.useRealTimers();
      const { store, handle, send, tick } = await watched(
        'urgency: normal\nnotify:\n  strategy: debounce\n  settle-for: 1s\n',
      );
      const db = storeWriter(store);
      const held = (state: string) =>
        vi.waitFor(() => {
          expect(
            store
              .getMonitorState('m', workspace)
              .notifyState.pendingDebounce?.observations.map(
                ({ observation }) => observation.title,
              ),
          ).toEqual([state]);
        });
      const retained = () => store.listMaterializationRetries();
      try {
        await send('v1');
        await held('v1');
        db.exec(
          "CREATE TRIGGER fault BEFORE INSERT ON monitor_events BEGIN SELECT RAISE(ABORT, 'fault'); END",
        );
        await vi.waitFor(
          async () => {
            await tick();
            expect(retained()).toHaveLength(1);
          },
          { timeout: 4 * SECOND, interval: 100 },
        );
        const v1At = new Date(
          (Math.floor(Date.now() / SECOND) + 60) * SECOND,
        ).toISOString();
        db.prepare(
          "UPDATE materialization_retry_outbox SET envelope = json_set(envelope, '$.observedAt', ?)",
        ).run(v1At);
        db.exec('DROP TRIGGER fault');

        await send('v2');
        await held('v2');
        db.exec('UPDATE materialization_retry_outbox SET next_attempt_at = 0');
        await vi.waitFor(
          async () => {
            await tick();
            expect(store.listEvents()).toHaveLength(2);
          },
          { timeout: 4 * SECOND, interval: 100 },
        );
        expect(times(store)).toEqual([
          ['v2', v1At],
          ['v1', v1At],
        ]);
      } finally {
        await handle.stop();
      }
    });
  });

  it('leaves a slow poll that a newer poll overtook at its own time', async () => {
    define('cadence:\n  interval: 30s\nurgency: normal\n');
    let finish: (observations: Observation[]) => void = () => undefined;
    const slow = open(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const newer = open(() => [observed('newer')]);
    const pending = slow.tick();
    await vi.waitFor(() => {
      expect(slow.observe).toHaveBeenCalledOnce();
    });
    stepClock(MINUTE);
    await newer.tick();
    stepClock(SECOND);
    finish([observed('slow')]);
    await pending;
    expect(times(slow.store)).toEqual([
      ['newer', '2026-06-01T09:01:00.000Z'],
      ['slow', '2026-06-01T09:00:00.000Z'],
    ]);
  });
});
