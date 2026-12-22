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
function open(poll: () => Observation[] = () => []) {
  const observe = vi.fn(() => Promise.resolve({ observations: poll() }));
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
