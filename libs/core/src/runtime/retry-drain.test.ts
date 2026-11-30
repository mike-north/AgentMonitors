/**
 * Retained materialization work is drained before newer source input
 * (002 §2.7). For one monitor, every retry in the outbox completes, in the
 * order it was admitted, before that monitor's source is asked for anything
 * newer; a retry that keeps failing pauses only its own monitor and is
 * reported every tick it recurs; and a delayed retry never reaches a session
 * that registered after the observation was admitted, even within the same
 * second.
 *
 * Faults are real SQLite triggers on `monitor_events`, so they behave the same
 * on the admitting connection and after the store is reopened.
 *
 * @see ../../../../docs/specs/002-runtime-delivery.md §2.7, §15 `materialization_retry_outbox`
 * @see https://www.sqlite.org/lang_createtrigger.html#raise
 */
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Database as BetterSQLiteClient } from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { createDb } from '../inbox/db.js';
import { SourceRegistry } from '../observation/registry.js';
import type {
  ObservationContext,
  ObservationResult,
  ObservationSource,
} from '../observation/types.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

const md = String.raw;

/** Admission time of the first span; retry backoff is measured from here. */
const T0 = new Date('2026-08-13T18:00:00.100Z');

const tempRoots: string[] = [];
const clients: BetterSQLiteClient[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const client of clients.splice(0)) if (client.open) client.close();
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Drive the runtime's clock without fake timers: retry envelopes require a
 * genuine Date instance, so only the zero-argument constructor and `now()`
 * are redirected.
 */
function stubClock(start: Date) {
  let time = start.getTime();
  vi.stubGlobal(
    'Date',
    new Proxy(Date, {
      construct(target, args) {
        return Reflect.construct(target, args.length === 0 ? [time] : args);
      },
      get(target, key, receiver) {
        return key === 'now' ? () => time : Reflect.get(target, key, receiver);
      },
    }),
  );
  return {
    advance(ms: number) {
      time += ms;
    },
  };
}

interface MonitorSpec {
  id: string;
  /** Items the source emits, one span per entry, advanced by its cursor. */
  spans: string[][];
}

/**
 * A stateful poll source: each call emits the span at its persisted cursor
 * and advances the cursor, so a skipped call is visible as an unconsumed span.
 */
function cursorSource(
  specs: MonitorSpec[],
  calls: { monitor: string; eventsBefore: string[] }[],
  eventsNow: () => string[],
): ObservationSource {
  return {
    name: 'drain-source',
    scopeSchema: { type: 'object' },
    stateful: true,
    observe(config, context: ObservationContext): Promise<ObservationResult> {
      const label = String(config['label']);
      calls.push({ monitor: label, eventsBefore: eventsNow() });
      const spans = specs.find(({ id }) => id === label)?.spans ?? [];
      const cursor =
        (context.previousState as { cursor?: number } | undefined)?.cursor ?? 0;
      const span = spans[cursor] ?? [];
      return Promise.resolve({
        observations: span.map((summary) => ({
          title: summary,
          summary,
          objectKey: summary,
          snapshotText: `${summary}-state`,
        })),
        nextState: { cursor: cursor + 1 },
      });
    },
  };
}

/** Extra `watch:` lines for a fixture monitor, each indented under `watch:`. */
type WatchLines = string;

function writeMonitor(
  monitorsDir: string,
  id: string,
  type: string,
  watchLines: WatchLines = 'interval: 1s',
): void {
  mkdirSync(path.join(monitorsDir, id), { recursive: true });
  writeFileSync(
    path.join(monitorsDir, id, 'MONITOR.md'),
    md`---
name: ${id}
watch:
  type: ${type}
  label: ${id}
  ${watchLines.split('\n').join('\n  ')}
urgency: normal
---
Handle it.
`,
    'utf8',
  );
}

interface SetupOptions {
  /** The source's registered name and every monitor's `watch.type`. */
  sourceName?: string;
  /** `watch:` lines besides `type` and `label` (default `interval: 1s`). */
  watchLines?: WatchLines;
  watch?: ObservationSource['watch'];
}

/**
 * Real runtime and store over one on-disk database, reopenable for restart.
 * Setting `source.fails` makes every later source call reject; setting
 * `source.outcome` adds that diagnostic to every later result.
 */
function setup(specs: MonitorSpec[], options: SetupOptions = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'agentmon-retry-drain-'));
  tempRoots.push(root);
  const monitorsDir = path.join(root, 'monitors');
  const sourceName = options.sourceName ?? 'drain-source';
  for (const { id } of specs)
    writeMonitor(monitorsDir, id, sourceName, options.watchLines);
  const dbPath = path.join(root, 'runtime.db');
  const calls: { monitor: string; eventsBefore: string[] }[] = [];
  const source: {
    fails: boolean;
    outcome?: 'rebaselined' | 'no-files-matched';
  } = { fails: false };

  const open = () => {
    const db = createDb(dbPath);
    // The branded InboxDb hides the driver; tests inspect durable rows directly.
    const client = (db as unknown as { $client: BetterSQLiteClient }).$client;
    clients.push(client);
    const store = new RuntimeStore(db);
    const registry = new SourceRegistry();
    const cursor = cursorSource(specs, calls, () => eventSummaries(client));
    registry.register({
      ...cursor,
      name: sourceName,
      ...(options.watch ? { watch: options.watch } : {}),
      async observe(config, context) {
        if (source.fails) {
          calls.push({ monitor: 'm', eventsBefore: eventSummaries(client) });
          throw new Error('source unavailable');
        }
        const result = await cursor.observe(config, context);
        return source.outcome ? { ...result, outcome: source.outcome } : result;
      },
    });
    const runtime = new AgentMonitorRuntime(store, registry, [
      claudeCodeAdapter,
    ]);
    return { client, store, runtime };
  };
  return { root, monitorsDir, calls, source, open };
}

/** Event summaries in materialization order (the private AUTOINCREMENT key). */
function eventSummaries(client: BetterSQLiteClient, monitorId?: string) {
  return client
    .prepare<[], { summary: string }>(
      `SELECT summary FROM monitor_events
       ${monitorId === undefined ? '' : `WHERE monitor_id = '${monitorId}'`}
       ORDER BY sequence`,
    )
    .all()
    .map(({ summary }) => summary);
}

function retrySummaries(client: BetterSQLiteClient): string[] {
  return client
    .prepare<[], { envelope: string }>(
      `SELECT envelope FROM materialization_retry_outbox
       ORDER BY admission_sequence`,
    )
    .all()
    .map(
      ({ envelope }) =>
        (JSON.parse(envelope) as { observation: { summary: string } })
          .observation.summary,
    );
}

function failSummary(client: BetterSQLiteClient, summary: string): void {
  client.exec(`CREATE TRIGGER fail_${summary}
    BEFORE INSERT ON monitor_events WHEN NEW.summary = '${summary}' BEGIN
    SELECT RAISE(ABORT, '${summary} write failed'); END;`);
}

function repair(client: BetterSQLiteClient, summary: string): void {
  client.exec(`DROP TRIGGER fail_${summary}`);
}

function erroredHistory(runtime: AgentMonitorRuntime, monitorId: string) {
  return runtime
    .listObservationHistory({ monitorId })
    .filter(({ result }) => result === 'errored');
}

function openSession(runtime: AgentMonitorRuntime, root: string, id: string) {
  return runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: id,
      workspacePath: root,
    }),
  );
}

describe('poll intake waits for retained work', () => {
  beforeEach(() => {
    clock = stubClock(T0);
  });
  let clock: ReturnType<typeof stubClock>;

  it.each(['tick', 'watch startup'] as const)(
    'drains a due retry before refusing malformed notify state during %s after reopen',
    async (entryPoint) => {
      const watch = vi.fn(async function* () {
        yield { observations: [] };
      });
      const f = setup([{ id: 'm', spans: [['A'], ['B']] }], { watch });
      const first = f.open();
      const session = openSession(first.runtime, f.root, 'retry-recipient');
      failSummary(first.client, 'A');
      expect(
        (await first.runtime.tick(f.monitorsDir, f.root)).emittedEventIds,
      ).toEqual([]);
      expect(retrySummaries(first.client)).toEqual(['A']);
      repair(first.client, 'A');
      first.client
        .prepare(
          'UPDATE monitor_state SET notify_state = ? WHERE monitor_id = ?',
        )
        .run(' {"suppressedUntil": false}', 'm');
      const sql = 'SELECT * FROM monitor_state WHERE monitor_id = ?';
      const before = first.client.prepare(sql).get('m');
      first.client.close();
      clock.advance(2_000);

      const reopened = f.open();
      const diagnostic = {
        monitorId: 'm',
        message: expect.stringContaining(f.root),
      };
      if (entryPoint === 'tick') {
        const result = await reopened.runtime.tick(f.monitorsDir, f.root);
        expect(result.emittedEventIds).toHaveLength(1);
        expect(result.erroredObservations).toEqual([diagnostic]);
      } else {
        const errors: { monitorId: string; message: string }[] = [];
        const handle = await reopened.runtime.watchMonitors(
          f.monitorsDir,
          f.root,
          {
            onError: (monitorId, error) =>
              errors.push({ monitorId, message: error.message }),
          },
        );
        try {
          expect(handle.monitorIds).toEqual([]);
          expect(errors).toEqual([diagnostic]);
        } finally {
          await handle.stop();
        }
      }

      expect(eventSummaries(reopened.client)).toEqual(['A']);
      expect(retrySummaries(reopened.client)).toEqual([]);
      expect(f.calls).toHaveLength(1);
      expect(watch).not.toHaveBeenCalled();
      expect(reopened.client.prepare(sql).get('m')).toEqual(before);
      expect(
        JSON.parse(readFileSync(session.hookStatePath, 'utf8')),
      ).toMatchObject({ unread: { normal: 1, total: 1 } });
    },
  );

  it.each([
    {
      label: 'absent',
      expression:
        "json_remove(envelope, '$.monitor.frontmatter.wakeOnDelivery')",
    },
    {
      label: 'non-boolean',
      expression:
        "json_set(envelope, '$.monitor.frontmatter.wakeOnDelivery', 'true')",
    },
  ])(
    'materializes a retained observation with $label wake permission as false',
    async ({ expression }) => {
      const f = setup([{ id: 'm', spans: [['A']] }]);
      const monitorPath = path.join(f.monitorsDir, 'm', 'MONITOR.md');
      writeFileSync(
        monitorPath,
        readFileSync(monitorPath, 'utf8').replace(
          'urgency: normal',
          'urgency: normal\nwake-on-delivery: true',
        ),
      );
      const { client, runtime } = f.open();
      failSummary(client, 'A');
      await runtime.tick(f.monitorsDir, f.root);
      expect(retrySummaries(client)).toEqual(['A']);
      // Older envelopes lack the key; invalid retained data cannot grant permission.
      client.exec(
        `UPDATE materialization_retry_outbox SET envelope = ${expression}`,
      );
      repair(client, 'A');
      clock.advance(2_000);
      const tick = await runtime.tick(f.monitorsDir, f.root);
      expect(tick.emittedEventIds).toHaveLength(1);
      expect(
        runtime
          .listEvents()
          .find((event) => event.id === tick.emittedEventIds[0]),
      ).toMatchObject({ summary: 'A', wakeOnDelivery: false });
    },
  );

  it('drains a due retry before observing newer input', async () => {
    const f = setup([{ id: 'm', spans: [['A'], ['B']] }]);
    const { client, runtime } = f.open();
    failSummary(client, 'A');

    const first = await runtime.tick(f.monitorsDir, f.root);
    expect(first.emittedEventIds).toEqual([]);
    expect(retrySummaries(client)).toEqual(['A']);

    repair(client, 'A');
    clock.advance(2_000);
    const second = await runtime.tick(f.monitorsDir, f.root);

    // A, retained first, materializes before B; the source is asked for B
    // only once A is an event.
    expect(eventSummaries(client)).toEqual(['A', 'B']);
    expect(second.emittedEventIds).toHaveLength(2);
    expect(second.erroredObservations).toEqual([]);
    expect(second.evaluatedMonitors).toEqual(['m']);
    expect(f.calls.map(({ eventsBefore }) => eventsBefore)).toEqual([
      [],
      ['A'],
    ]);
    expect(retrySummaries(client)).toEqual([]);
  });

  it('does not observe while a retry is pending, failing or backing off', async () => {
    const f = setup([{ id: 'm', spans: [['A'], ['B']] }]);
    const { client, store, runtime } = f.open();
    failSummary(client, 'A');
    await runtime.tick(f.monitorsDir, f.root);

    // Due and still failing: the attempt is reported; the source is not called.
    clock.advance(2_000);
    const failed = await runtime.tick(f.monitorsDir, f.root);
    expect(failed.erroredObservations).toEqual([
      { monitorId: 'm', message: expect.stringContaining('A write failed') },
    ]);
    expect(failed.evaluatedMonitors).toEqual(['m']);
    expect(f.calls).toHaveLength(1);

    // The monitor's own interval has elapsed but the retry is backing off.
    repair(client, 'A');
    clock.advance(1_500);
    const waiting = await runtime.tick(f.monitorsDir, f.root);
    const [retry] = store.listMaterializationRetries({
      monitorId: 'm',
    });
    expect(waiting.erroredObservations).toEqual([]);
    expect(waiting.emittedEventIds).toEqual([]);
    expect(waiting.skippedMonitors).toEqual([
      { monitorId: 'm', nextDueAt: retry?.nextAttemptAt },
    ]);
    expect(f.calls).toHaveLength(1);

    clock.advance(10_000);
    await runtime.tick(f.monitorsDir, f.root);
    expect(eventSummaries(client)).toEqual(['A', 'B']);
    expect(f.calls).toHaveLength(2);
  });

  it('isolates a retry that keeps failing and reports it every tick it recurs', async () => {
    const f = setup([
      { id: 'broken', spans: [['X'], ['Y'], ['Z']] },
      {
        id: 'healthy',
        spans: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8'].map((s) => [s]),
      },
    ]);
    const { client, store, runtime } = f.open();
    failSummary(client, 'X');

    const ticks = 8;
    for (let tick = 1; tick <= ticks; tick += 1) {
      const result = await runtime.tick(f.monitorsDir, f.root);
      // The healthy sibling keeps ticking and emitting.
      expect(eventSummaries(client, 'healthy')).toHaveLength(tick);
      const brokenErrors = result.erroredObservations.filter(
        ({ monitorId }) => monitorId === 'broken',
      );
      expect(brokenErrors).toHaveLength(1);
      expect(brokenErrors[0]?.message).toContain('X write failed');
      // One durable `errored` row for every tick the failure recurs.
      expect(erroredHistory(runtime, 'broken')).toHaveLength(tick);
      // Past every backoff step, so each tick is a due attempt or a terminal block.
      clock.advance(600_000);
    }

    const [retry] = store.listMaterializationRetries({
      monitorId: 'broken',
    });
    expect(retry?.status).toBe('terminal');
    // Its source was asked once; Y and Z were never accepted behind X.
    expect(f.calls.filter(({ monitor }) => monitor === 'broken')).toHaveLength(
      1,
    );
    expect(eventSummaries(client, 'broken')).toEqual([]);
  });

  it('drains retries recorded before a restart first, in order, exactly once', async () => {
    const f = setup([{ id: 'm', spans: [['A', 'B', 'C'], ['D']] }]);
    const before = f.open();
    failSummary(before.client, 'A');
    await before.runtime.tick(f.monitorsDir, f.root);
    expect(retrySummaries(before.client)).toEqual(['A', 'B', 'C']);
    repair(before.client, 'A');
    before.client.close();

    clock.advance(2_000);
    const after = f.open();
    const drained = await after.runtime.tick(f.monitorsDir, f.root);
    expect(eventSummaries(after.client)).toEqual(['A', 'B', 'C', 'D']);
    expect(drained.emittedEventIds).toHaveLength(4);
    expect(retrySummaries(after.client)).toEqual([]);
    // The restarted source is asked for D only after the retained span drained.
    expect(f.calls.at(-1)?.eventsBefore).toEqual(['A', 'B', 'C']);

    clock.advance(2_000);
    await after.runtime.tick(f.monitorsDir, f.root);
    expect(eventSummaries(after.client)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('never projects a retry into a session registered after admission in the same second', async () => {
    const f = setup([{ id: 'm', spans: [['A'], ['B']] }]);
    const { client, runtime } = f.open();
    const early = openSession(runtime, f.root, 'early');
    failSummary(client, 'A');
    await runtime.tick(f.monitorsDir, f.root);

    // Same wall-clock second as A's admission (18:00:00.100).
    clock.advance(500);
    const late = openSession(runtime, f.root, 'late');
    expect(Math.floor(late.baselineAt.getTime() / 1_000)).toBe(
      Math.floor(T0.getTime() / 1_000),
    );

    repair(client, 'A');
    clock.advance(1_500);
    await runtime.tick(f.monitorsDir, f.root);

    const projections = client
      .prepare<[], { session: string; summary: string }>(
        `SELECT s.session_id AS session, e.summary AS summary
         FROM session_event_state s JOIN monitor_events e ON e.id = s.event_id
         ORDER BY e.sequence, s.session_id`,
      )
      .all();
    // Ordered by event, then by session id (ULIDs: early sorts before late).
    expect(projections).toEqual([
      { session: early.id, summary: 'A' },
      { session: early.id, summary: 'B' },
      { session: late.id, summary: 'B' },
    ]);
    // No cursor was seeded for the late session from the pre-registration change.
    expect(
      client
        .prepare(
          `SELECT count(*) AS n FROM session_object_cursor
           WHERE session_id = ? AND object_key = 'A'`,
        )
        .get(late.id),
    ).toEqual({ n: 0 });
  });
});

describe('watch intake waits for retained work', () => {
  it('drains a retained batch before pulling the next batch', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'agentmon-retry-drain-'));
    tempRoots.push(root);
    const monitorsDir = path.join(root, 'monitors');
    writeMonitor(monitorsDir, 'w', 'drain-watch');
    const db = createDb(path.join(root, 'runtime.db'));
    const client = (db as unknown as { $client: BetterSQLiteClient }).$client;
    clients.push(client);
    const store = new RuntimeStore(db);
    const pulls: string[][] = [];
    const registry = new SourceRegistry();
    registry.register({
      name: 'drain-watch',
      scopeSchema: { type: 'object' },
      observe: () => Promise.resolve({ observations: [] }),
      async *watch(_config, context) {
        for (const summary of ['A', 'B']) {
          pulls.push(eventSummaries(client));
          yield {
            observations: [
              { title: summary, summary, objectKey: summary, snapshotText: '' },
            ],
            nextState: { after: summary },
          };
        }
        await new Promise<void>((resolve) => {
          if (context.signal?.aborted) resolve();
          context.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    const runtime = new AgentMonitorRuntime(store, registry, [
      claudeCodeAdapter,
    ]);
    failSummary(client, 'A');
    const errors: string[] = [];
    const handle = await runtime.watchMonitors(monitorsDir, root, {
      onError: (_id, error) => {
        errors.push(error.message);
        // Repair once A is durably retained, so its retry can succeed.
        if (retrySummaries(client).includes('A')) {
          try {
            repair(client, 'A');
          } catch {
            // Already repaired by an earlier report.
          }
        }
      },
    });
    try {
      await vi.waitFor(
        () => expect(eventSummaries(client)).toEqual(['A', 'B']),
        { timeout: 10_000, interval: 50 },
      );
      // B was requested only after A materialized from the outbox.
      expect(pulls).toEqual([[], ['A']]);
      expect(retrySummaries(client)).toEqual([]);
      expect(errors[0]).toContain('A write failed');
    } finally {
      await handle.stop();
    }
    // The retry backoff runs on real time: at least one second, rounded up.
  }, 20_000);
});

describe('watch intake when a failed attempt cannot be recorded', () => {
  /**
   * Bug: when `markMaterializationRetryFailed` itself throws, the retry row
   * stays due, so the watcher drain re-attempted with no delay (about 1,000
   * attempts, `onError` calls and `errored` rows per second; 008 §8).
   */
  it('waits instead of spinning when recording the failed attempt also fails', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'agentmon-retry-drain-'));
    tempRoots.push(root);
    const monitorsDir = path.join(root, 'monitors');
    writeMonitor(monitorsDir, 'w', 'hot-watch');
    const db = createDb(path.join(root, 'runtime.db'));
    const client = (db as unknown as { $client: BetterSQLiteClient }).$client;
    clients.push(client);
    const store = new RuntimeStore(db);
    const registry = new SourceRegistry();
    registry.register({
      name: 'hot-watch',
      scopeSchema: { type: 'object' },
      observe: () => Promise.resolve({ observations: [] }),
      async *watch(_config, context) {
        yield {
          observations: [
            { title: 'A', summary: 'A', objectKey: 'A', snapshotText: '' },
          ],
          nextState: { a: 1 },
        };
        await new Promise<void>((resolve) => {
          context.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    const runtime = new AgentMonitorRuntime(store, registry, [
      claudeCodeAdapter,
    ]);
    failSummary(client, 'A');
    let attempts = 0;
    const realComplete = store.completeMaterializationRetry.bind(store);
    store.completeMaterializationRetry = ((
      ...args: Parameters<typeof realComplete>
    ) => {
      attempts += 1;
      return realComplete(...args);
    }) as typeof realComplete;
    store.markMaterializationRetryFailed = () => {
      throw new Error('SQLITE_FULL: database or disk is full');
    };
    let errors = 0;
    const handle = await runtime.watchMonitors(monitorsDir, root, {
      onError: () => {
        errors += 1;
      },
    });
    try {
      // The first attempt follows the batch; then the watcher must wait for
      // the retry policy's first delay (1s) rather than re-attempt at once.
      await vi.waitFor(() => expect(attempts).toBeGreaterThan(0), {
        timeout: 5_000,
        interval: 10,
      });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      // Spinning gives well over 100 here; a floor-paced loop gives 2 or 3.
      expect(attempts).toBeLessThanOrEqual(5);
      expect(errors).toBeLessThanOrEqual(5);
      const rows = client
        .prepare<
          [],
          { n: number }
        >("SELECT count(*) AS n FROM observation_history WHERE result = 'errored'")
        .get();
      expect(rows?.n).toBeLessThanOrEqual(5);
    } finally {
      await handle.stop();
    }
  }, 20_000);
});

describe('watch intake after a restart', () => {
  let clock: ReturnType<typeof stubClock>;
  beforeEach(() => {
    clock = stubClock(T0);
  });

  it('keeps a restarted watcher closed until its retained batch drains, then pulls', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'agentmon-retry-drain-'));
    tempRoots.push(root);
    const monitorsDir = path.join(root, 'monitors');
    writeMonitor(monitorsDir, 'w', 'drain-watch');
    const dbPath = path.join(root, 'runtime.db');
    const pulls: string[][] = [];
    let generation = 0;

    const open = () => {
      const db = createDb(dbPath);
      const client = (db as unknown as { $client: BetterSQLiteClient }).$client;
      clients.push(client);
      const registry = new SourceRegistry();
      registry.register({
        name: 'drain-watch',
        scopeSchema: { type: 'object' },
        observe: () => Promise.resolve({ observations: [] }),
        async *watch(_config, context) {
          // Before the restart the producer yields A and B; after it, C.
          const batch = generation++ === 0 ? ['A', 'B'] : ['C'];
          pulls.push(eventSummaries(client));
          yield {
            observations: batch.map((summary) => ({
              title: summary,
              summary,
              objectKey: summary,
              snapshotText: '',
            })),
            nextState: { after: batch.at(-1) },
          };
          await new Promise<void>((resolve) => {
            if (context.signal?.aborted) resolve();
            context.signal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      });
      const runtime = new AgentMonitorRuntime(new RuntimeStore(db), registry, [
        claudeCodeAdapter,
      ]);
      return { client, runtime };
    };

    const before = open();
    failSummary(before.client, 'A');
    const first = await before.runtime.watchMonitors(monitorsDir, root);
    await vi.waitFor(() =>
      expect(retrySummaries(before.client)).toEqual(['A', 'B']),
    );
    await first.stop();
    repair(before.client, 'A');
    before.client.close();

    // Restarted before the retry is due: startup cannot drain it, so the
    // watcher's gate stays closed and its source is not asked for anything.
    const after = open();
    const errors: string[] = [];
    const second = await after.runtime.watchMonitors(monitorsDir, root, {
      onError: (_id, error) => errors.push(error.message),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(pulls).toHaveLength(1);
      expect(eventSummaries(after.client)).toEqual([]);
      expect(errors).toEqual([]);

      // A later tick drains the retained batch in order, then opens the gate.
      clock.advance(2_000);
      const tick = await after.runtime.tick(monitorsDir, root);
      expect(tick.emittedEventIds).toHaveLength(2);
      await vi.waitFor(() =>
        expect(eventSummaries(after.client)).toEqual(['A', 'B', 'C']),
      );
      expect(pulls).toEqual([[], ['A', 'B']]);
      expect(retrySummaries(after.client)).toEqual([]);
    } finally {
      await second.stop();
    }
  });
});

describe('retry recipients for rows written before positions were reserved', () => {
  beforeEach(() => {
    stubClock(T0);
  });

  /** Retain A, then open sessions around its admission and complete it. */
  async function retainA() {
    const f = setup([{ id: 'm', spans: [['A']] }]);
    const { client, store, runtime } = f.open();
    const before = openSession(runtime, f.root, 'before');
    failSummary(client, 'A');
    await runtime.tick(f.monitorsDir, f.root);
    const after = openSession(runtime, f.root, 'after');
    repair(client, 'A');
    return { f, client, store, runtime, before, after };
  }

  function recipientsOfA(client: BetterSQLiteClient): string[] {
    return client
      .prepare<[], { session: string }>(
        `SELECT s.session_id AS session FROM session_event_state s
         JOIN monitor_events e ON e.id = s.event_id
         WHERE e.summary = 'A' ORDER BY s.session_id`,
      )
      .all()
      .map(({ session }) => session);
  }

  it('excludes every positioned session from a retry queued before positions existed', async () => {
    const { f, client, runtime } = await retainA();
    client.exec(
      'UPDATE materialization_retry_outbox SET admission_sequence = NULL',
    );
    // Even a session registered before the retry has a position, so it is
    // newer than any retry without one.
    stubClock(new Date(T0.getTime() + 2_000));
    await runtime.tick(f.monitorsDir, f.root);
    expect(eventSummaries(client)).toEqual(['A']);
    expect(recipientsOfA(client)).toEqual([]);
  });

  it('compares a session without a position by its registration time', async () => {
    const { f, client, runtime, before, after } = await retainA();
    client.exec('UPDATE agent_sessions SET registration_sequence = NULL');
    // Whole-second registration time against the observation time: a session
    // from the same second counts as registered before (the legacy order).
    stubClock(new Date(T0.getTime() + 2_000));
    const late = openSession(runtime, f.root, 'late');
    await runtime.tick(f.monitorsDir, f.root);
    expect(recipientsOfA(client)).toEqual([before.id, after.id].sort());
    expect(recipientsOfA(client)).not.toContain(late.id);
  });

  it('keeps a resumed session at its original position', async () => {
    const { f, client, runtime, before } = await retainA();
    const position = () =>
      client
        .prepare<
          [string],
          { position: number | null }
        >('SELECT registration_sequence AS position FROM agent_sessions WHERE id = ?')
        .get(before.id)?.position;
    const original = position();
    expect(original).toEqual(expect.any(Number));
    // Resuming the same host session after the retry was admitted does not
    // move it after that admission.
    expect(openSession(runtime, f.root, 'before').id).toBe(before.id);
    expect(position()).toBe(original);
    stubClock(new Date(T0.getTime() + 2_000));
    await runtime.tick(f.monitorsDir, f.root);
    expect(recipientsOfA(client)).toEqual([before.id]);
  });
});

/**
 * Held work beside retained work (002 §2.6, §2.7). A debounce flush whose
 * write fails leaves its batch as a retry while the same span starts a newer
 * hold. When the source then rejects, the held-work flush that a failing
 * source would otherwise run (§2.6) must not release the newer hold ahead of
 * the retry: the drain comes first and the source is not called.
 */
describe('held work waits behind retained work while the source fails', () => {
  let clock: ReturnType<typeof stubClock>;
  beforeEach(() => {
    clock = stubClock(T0);
  });

  function heldBesideRetry() {
    const root = mkdtempSync(path.join(tmpdir(), 'agentmon-retry-drain-held-'));
    tempRoots.push(root);
    const monitorsDir = path.join(root, 'monitors');
    const id = 'm';
    mkdirSync(path.join(monitorsDir, id), { recursive: true });
    writeFileSync(
      path.join(monitorsDir, id, 'MONITOR.md'),
      md`---
name: ${id}
watch:
  type: drain-source
  label: ${id}
  interval: 1s
urgency: normal
notify:
  strategy: debounce
  settle-for: 1s
---
Handle it.
`,
      'utf8',
    );
    const db = createDb(path.join(root, 'runtime.db'));
    const client = (db as unknown as { $client: BetterSQLiteClient }).$client;
    clients.push(client);
    const store = new RuntimeStore(db);
    const calls: { monitor: string; eventsBefore: string[] }[] = [];
    const source = cursorSource(
      [{ id: 'm', spans: [['A'], ['C']] }],
      calls,
      () => eventSummaries(client),
    );
    const failing = { source: false };
    const registry = new SourceRegistry();
    registry.register({
      ...source,
      observe(config, context) {
        if (!failing.source) return source.observe(config, context);
        calls.push({ monitor: 'm', eventsBefore: eventSummaries(client) });
        return Promise.reject(new Error('source unavailable'));
      },
    });
    const runtime = new AgentMonitorRuntime(store, registry, [
      claudeCodeAdapter,
    ]);
    const held = () =>
      (
        store.getMonitorState('m', root).notifyState as {
          pendingDebounce?: {
            observations: { observation: { summary: string } }[];
          };
        }
      ).pendingDebounce?.observations.map(
        ({ observation }) => observation.summary,
      );
    return { root, monitorsDir, client, store, runtime, calls, failing, held };
  }

  /** A held, then flushed at its deadline into a failing write while C is held. */
  async function retainAWhileCIsHeld(f: ReturnType<typeof heldBesideRetry>) {
    await f.runtime.tick(f.monitorsDir, f.root);
    expect(f.held()).toEqual(['A']);
    failSummary(f.client, 'A');
    clock.advance(1_000);
    await f.runtime.tick(f.monitorsDir, f.root);
    expect(retrySummaries(f.client)).toEqual(['A']);
    expect(f.held()).toEqual(['C']);
    expect(eventSummaries(f.client)).toEqual([]);
    expect(f.calls).toHaveLength(2);
    f.failing.source = true;
  }

  function triggeredRows(f: ReturnType<typeof heldBesideRetry>) {
    return f.runtime
      .listObservationHistory({ monitorId: 'm' })
      .filter(({ result }) => result === 'triggered');
  }

  it('keeps a due hold held behind a failing retry, then flushes it after the retry', async () => {
    const f = heldBesideRetry();
    await retainAWhileCIsHeld(f);
    const triggeredBefore = triggeredRows(f).length;

    // Both the retry and C's debounce deadline are due; the retry still fails.
    clock.advance(2_000);
    const blocked = await f.runtime.tick(f.monitorsDir, f.root);
    // Nothing newer than A is released: C stays held, no event exists.
    expect(eventSummaries(f.client)).toEqual([]);
    expect(f.held()).toEqual(['C']);
    expect(retrySummaries(f.client)).toEqual(['A']);
    expect(blocked.emittedEventIds).toEqual([]);
    // Only the retry failure is reported: the source was not called, so no
    // source failure occurred and no held flush ran.
    expect(blocked.erroredObservations).toEqual([
      { monitorId: 'm', message: expect.stringContaining('A write failed') },
    ]);
    expect(f.calls).toHaveLength(2);
    expect(triggeredRows(f)).toHaveLength(triggeredBefore);

    // Once the retry completes, the failing source's held flush releases C
    // after it, never ahead of it.
    repair(f.client, 'A');
    clock.advance(600_000);
    const drained = await f.runtime.tick(f.monitorsDir, f.root);
    expect(eventSummaries(f.client)).toEqual(['A', 'C']);
    expect(drained.emittedEventIds).toHaveLength(2);
    expect(drained.erroredObservations).toEqual([
      { monitorId: 'm', message: 'source unavailable' },
    ]);
    expect(f.held()).toBeUndefined();
    expect(retrySummaries(f.client)).toEqual([]);
    expect(f.calls).toHaveLength(3);
  });

  it('keeps a due hold held behind a terminal retry while the source fails', async () => {
    const f = heldBesideRetry();
    await retainAWhileCIsHeld(f);
    const triggeredBefore = triggeredRows(f).length;

    for (let tick = 0; tick < 6; tick += 1) {
      clock.advance(600_000);
      const result = await f.runtime.tick(f.monitorsDir, f.root);
      expect(eventSummaries(f.client)).toEqual([]);
      expect(f.held()).toEqual(['C']);
      expect(result.emittedEventIds).toEqual([]);
      expect(result.erroredObservations).toEqual([
        { monitorId: 'm', message: expect.stringContaining('A write failed') },
      ]);
    }
    const [retry] = f.store.listMaterializationRetries({ monitorId: 'm' });
    expect(retry?.status).toBe('terminal');
    // Never observed behind the retry: no source failure, no held flush.
    expect(f.calls).toHaveLength(2);
    expect(f.held()).toEqual(['C']);
    expect(eventSummaries(f.client)).toEqual([]);
    expect(triggeredRows(f)).toHaveLength(triggeredBefore);
  });
  /** Rows the next tick writes for `m`, newest first. */
  async function tickRows(f: ReturnType<typeof heldBesideRetry>) {
    const rows = () =>
      f.runtime
        .listObservationHistory({ monitorId: 'm' })
        .map(({ result, observationData }) => ({ result, observationData }));
    const before = rows().length;
    await f.runtime.tick(f.monitorsDir, f.root);
    const after = rows();
    return after.slice(0, after.length - before);
  }

  it('counts the drained retry in the held flush row written beside a source failure (002 §2.7)', async () => {
    const f = heldBesideRetry();
    await retainAWhileCIsHeld(f);

    repair(f.client, 'A');
    clock.advance(600_000);
    expect(await tickRows(f)).toEqual([
      { result: 'errored', observationData: { error: 'source unavailable' } },
      { result: 'triggered', observationData: { observed: 0, emitted: 2 } },
    ]);
    expect(eventSummaries(f.client)).toEqual(['A', 'C']);
  });

  it('records the drained retry before the errored row of a held flush that fails', async () => {
    const f = heldBesideRetry();
    await retainAWhileCIsHeld(f);

    repair(f.client, 'A');
    f.client.exec(`CREATE TRIGGER fail_state BEFORE UPDATE ON monitor_state
      BEGIN SELECT RAISE(ABORT, 'state write failed'); END;`);
    clock.advance(600_000);
    expect(await tickRows(f)).toEqual([
      { result: 'errored', observationData: { error: 'source unavailable' } },
      {
        result: 'errored',
        observationData: {
          error: expect.stringContaining('state write failed'),
        },
      },
      { result: 'triggered', observationData: { observed: 0, emitted: 1 } },
    ]);
    expect(eventSummaries(f.client)).toEqual(['A']);
    expect(f.held()).toEqual(['C']);
  });

  it('records the drained retry before the errored row of a notify edit that is blocked', async () => {
    const f = heldBesideRetry();
    await retainAWhileCIsHeld(f);
    f.failing.source = false;

    // Dropping the debounce releases C at reconciliation, and C's write fails.
    repair(f.client, 'A');
    failSummary(f.client, 'C');
    writeMonitor(f.monitorsDir, 'm', 'drain-source');
    clock.advance(600_000);
    expect(await tickRows(f)).toEqual([
      {
        result: 'errored',
        observationData: {
          error: expect.stringContaining('Notify edit blocked'),
        },
      },
      { result: 'triggered', observationData: { observed: 0, emitted: 1 } },
    ]);
    expect(eventSummaries(f.client)).toEqual(['A']);
    expect(f.held()).toEqual(['C']);
  });
});

/**
 * A tick records one `observation_history` row per monitor, and a retry its
 * drain completes counts in that row's `emitted` (002 §2.7, §15
 * `observation_history`): `triggered` means at least one event was emitted.
 */
describe('history of a tick that drains retained work', () => {
  beforeEach(() => {
    clock = stubClock(T0);
  });
  let clock: ReturnType<typeof stubClock>;

  function outcomes(runtime: AgentMonitorRuntime) {
    return runtime
      .listObservationHistory({ monitorId: 'm' })
      .map(({ result, observationData }) => ({ result, observationData }));
  }

  /** Rows written by `tick`, newest first. */
  async function tickRows(
    runtime: AgentMonitorRuntime,
    f: ReturnType<typeof setup>,
  ) {
    const before = outcomes(runtime).length;
    await runtime.tick(f.monitorsDir, f.root);
    const after = outcomes(runtime);
    return after.slice(0, after.length - before);
  }

  it('records a drain-only tick as one triggered row counting the drained events', async () => {
    const f = setup([{ id: 'm', spans: [['A', 'B'], []] }]);
    const { client, runtime } = f.open();
    failSummary(client, 'A');
    await runtime.tick(f.monitorsDir, f.root);
    expect(retrySummaries(client)).toEqual(['A', 'B']);

    repair(client, 'A');
    clock.advance(2_000);
    expect(await tickRows(runtime, f)).toEqual([
      { result: 'triggered', observationData: { observed: 0, emitted: 2 } },
    ]);
    expect(eventSummaries(client)).toEqual(['A', 'B']);
  });

  it('adds drained events to the emitted count of the span observed after them', async () => {
    const f = setup([{ id: 'm', spans: [['A'], ['B', 'C']] }]);
    const { client, runtime } = f.open();
    failSummary(client, 'A');
    await runtime.tick(f.monitorsDir, f.root);

    repair(client, 'A');
    clock.advance(2_000);
    expect(await tickRows(runtime, f)).toEqual([
      { result: 'triggered', observationData: { observed: 2, emitted: 3 } },
    ]);
    expect(eventSummaries(client)).toEqual(['A', 'B', 'C']);
  });

  it('still records no-change when nothing drained and nothing new was observed', async () => {
    const f = setup([{ id: 'm', spans: [['A'], []] }]);
    const { runtime } = f.open();
    await runtime.tick(f.monitorsDir, f.root);

    clock.advance(2_000);
    expect(await tickRows(runtime, f)).toEqual([
      { result: 'no-change', observationData: { observed: 0, emitted: 0 } },
    ]);
  });

  it('records only the errored row for a drain attempt that fails', async () => {
    const f = setup([{ id: 'm', spans: [['A'], []] }]);
    const { client, store, runtime } = f.open();
    failSummary(client, 'A');
    await runtime.tick(f.monitorsDir, f.root);
    const [retry] = store.listMaterializationRetries({ monitorId: 'm' });

    clock.advance(2_000);
    expect(await tickRows(runtime, f)).toEqual([
      {
        result: 'errored',
        observationData: {
          error: expect.stringMatching(
            new RegExp(
              `^Materialization retry ${String(retry?.id)} failed: .*A write failed`,
            ),
          ),
        },
      },
    ]);
  });

  it('records completed retries before the failure that stops the drain', async () => {
    const f = setup([{ id: 'm', spans: [['A', 'B'], []] }]);
    const { client, store, runtime } = f.open();
    failSummary(client, 'A');
    await runtime.tick(f.monitorsDir, f.root);
    const retryB = store
      .listMaterializationRetries({ monitorId: 'm' })
      .find(({ envelope }) => envelope.observation.summary === 'B');

    repair(client, 'A');
    failSummary(client, 'B');
    clock.advance(2_000);
    // The failure stays the newest outcome, as for a span whose later sibling fails.
    expect(await tickRows(runtime, f)).toEqual([
      {
        result: 'errored',
        observationData: {
          error: expect.stringMatching(
            new RegExp(
              `^Materialization retry ${String(retryB?.id)} failed: .*B write failed`,
            ),
          ),
        },
      },
      { result: 'triggered', observationData: { observed: 0, emitted: 1 } },
    ]);
    expect(eventSummaries(client)).toEqual(['A']);
    expect(retrySummaries(client)).toEqual(['B']);
  });
  /** Retain A and B: A's write fails, so its whole span is queued. */
  async function retainAB(f: ReturnType<typeof setup>) {
    const opened = f.open();
    failSummary(opened.client, 'A');
    await opened.runtime.tick(f.monitorsDir, f.root);
    expect(retrySummaries(opened.client)).toEqual(['A', 'B']);
    return opened;
  }

  const sourceUnavailable = {
    result: 'errored',
    observationData: { error: 'source unavailable' },
  };

  it('records drained retries before the errored row of a source that then fails', async () => {
    const f = setup([{ id: 'm', spans: [['A', 'B'], ['C']] }]);
    const { client, runtime } = await retainAB(f);

    repair(client, 'A');
    f.source.fails = true;
    clock.advance(2_000);
    expect(await tickRows(runtime, f)).toEqual([
      sourceUnavailable,
      { result: 'triggered', observationData: { observed: 0, emitted: 2 } },
    ]);
    expect(eventSummaries(client)).toEqual(['A', 'B']);
  });

  it('records a drain on a tick where the monitor is not yet due', async () => {
    const f = setup([{ id: 'm', spans: [['A', 'B'], ['C']] }], {
      watchLines: 'interval: 1h',
    });
    const { client, runtime } = await retainAB(f);

    repair(client, 'A');
    clock.advance(2_000);
    expect(await tickRows(runtime, f)).toEqual([
      { result: 'triggered', observationData: { observed: 0, emitted: 2 } },
    ]);
    expect(eventSummaries(client)).toEqual(['A', 'B']);
    // The source was not asked for C: the monitor was not due.
    expect(f.calls).toHaveLength(1);
  });

  it('records drained retries before the errored row of a terminal retry behind them', async () => {
    const f = setup([{ id: 'm', spans: [['A', 'B'], ['C']] }]);
    const { client, runtime } = await retainAB(f);

    repair(client, 'A');
    client.exec(`UPDATE materialization_retry_outbox SET status = 'terminal'
      WHERE json_extract(envelope, '$.observation.summary') = 'B'`);
    clock.advance(2_000);
    expect(await tickRows(runtime, f)).toEqual([
      {
        result: 'errored',
        observationData: {
          error: expect.stringMatching(
            /^Materialization retry \S+ stopped after/,
          ),
        },
      },
      { result: 'triggered', observationData: { observed: 0, emitted: 1 } },
    ]);
    expect(eventSummaries(client)).toEqual(['A']);
  });

  it('records drained retries before the errored row of a schedule that cannot be evaluated', async () => {
    const f = setup([{ id: 'm', spans: [['A', 'B'], ['C']] }], {
      sourceName: 'schedule',
      watchLines: "cron: '* * * * *'\ntimezone: UTC",
    });
    const { client, runtime } = await retainAB(f);

    repair(client, 'A');
    writeMonitor(
      f.monitorsDir,
      'm',
      'schedule',
      "cron: '* * * * *'\ntimezone: Not/AZone",
    );
    clock.advance(2_000);
    expect(await tickRows(runtime, f)).toEqual([
      {
        result: 'errored',
        observationData: { error: expect.stringContaining('Not/AZone') },
      },
      { result: 'triggered', observationData: { observed: 0, emitted: 2 } },
    ]);
  });

  it('records drained retries before the errored row of an ingest that throws', async () => {
    const f = setup([{ id: 'm', spans: [['A', 'B'], ['C']] }]);
    const { client, runtime } = await retainAB(f);

    repair(client, 'A');
    client.exec(`CREATE TRIGGER fail_state BEFORE UPDATE ON monitor_state
      BEGIN SELECT RAISE(ABORT, 'state write failed'); END;`);
    clock.advance(2_000);
    expect(await tickRows(runtime, f)).toEqual([
      {
        result: 'errored',
        observationData: {
          error: expect.stringContaining('state write failed'),
        },
      },
      { result: 'triggered', observationData: { observed: 0, emitted: 2 } },
    ]);
    expect(eventSummaries(client)).toEqual(['A', 'B']);
  });

  it.each(['no-files-matched', 'rebaselined'] as const)(
    'keeps a %s source outcome on the triggered row of a tick that drained retries',
    async (outcome) => {
      const f = setup([{ id: 'm', spans: [['A', 'B'], []] }]);
      const { client, runtime } = await retainAB(f);

      repair(client, 'A');
      f.source.outcome = outcome;
      clock.advance(2_000);
      expect(await tickRows(runtime, f)).toEqual([
        {
          result: 'triggered',
          observationData: { observed: 0, emitted: 2, sourceOutcome: outcome },
        },
      ]);
    },
  );

  it('explains a drained tick whose source matched no files as an observation failure', async () => {
    const f = setup([{ id: 'm', spans: [['A', 'B'], []] }]);
    const { client, runtime } = await retainAB(f);

    repair(client, 'A');
    f.source.outcome = 'no-files-matched';
    clock.advance(2_000);
    await runtime.tick(f.monitorsDir, f.root);
    const report = await runtime.explainMonitor({
      monitorsDir: f.monitorsDir,
      monitorId: 'm',
      workspacePath: f.root,
    });
    expect(report.stages).toContainEqual(
      expect.objectContaining({
        id: 'observation',
        status: 'failure',
        reason: expect.stringContaining('matched zero files'),
      }),
    );
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * A poll result retained behind a blocked notify edit (002 §4.6) is admitted
 * on a later tick, after that tick's drain. Its span row counts the drained
 * retry too, so the tick writes one row, not two (002 §2.7 **History**). The
 * retry is queued by a second runtime on the same database, as a `daemon once`
 * beside a running daemon would.
 */
describe('history of a tick that drains retained work, then resumes a retained poll result', () => {
  it('counts the drained retry in the resumed result row', async () => {
    const clock = stubClock(T0);
    const root = mkdtempSync(
      path.join(tmpdir(), 'agentmon-retry-drain-resume-'),
    );
    tempRoots.push(root);
    const dir = path.join(root, 'monitors');
    mkdirSync(dir);
    const file = path.join(dir, 'held.md');
    const dbPath = path.join(root, 'state.sqlite');
    const open = () => {
      const db = createDb(dbPath);
      const client = (db as unknown as { $client: BetterSQLiteClient }).$client;
      clients.push(client);
      return { client, store: new RuntimeStore(db) };
    };
    const { client, store } = open();
    const started = deferred<undefined>();
    const pending = deferred<ObservationResult>();
    let calls = 0;
    const registry = new SourceRegistry();
    registry.register({
      name: 'handoff-source',
      stateful: true,
      scopeSchema: { type: 'object' },
      observe() {
        calls += 1;
        if (calls === 1)
          return Promise.resolve({
            observations: [
              {
                title: 'A',
                summary: 'A',
                snapshotText: 'A',
                objectKey: 'objA',
              },
            ],
            nextState: { cursor: 1 },
          });
        if (calls === 2) {
          started.resolve(undefined);
          return pending.promise;
        }
        return Promise.resolve({ observations: [], nextState: { cursor: 99 } });
      },
    });
    const runtime = new AgentMonitorRuntime(store, registry, [
      claudeCodeAdapter,
    ]);
    openSession(runtime, root, 'owner');
    const state = () => store.getMonitorState('held', root);
    const edit = (notify: string) => {
      writeFileSync(
        file,
        md`---
watch:
  type: handoff-source
  interval: 1h
baseline-strategy: incremental
${notify}---
Handle it.
`,
      );
    };
    const rows = () =>
      runtime
        .listObservationHistory({ monitorId: 'held' })
        .map(({ result, observationData }) => ({ result, observationData }));

    try {
      // A is held; a second poll then waits in the source.
      edit('notify:\n  strategy: debounce\n  settle-for: 1h\n');
      await runtime.tick(dir, root);
      store.setMonitorState('held', root, {
        ...state(),
        lastObservationAt: new Date('2000-01-01T00:00:00Z'),
      });
      const slow = runtime.tick(dir, root);
      await started.promise;

      // Dropping the debounce releases A, and that write fails: the edit is
      // blocked, so the poll's result B is retained in process.
      edit('');
      client.exec(`CREATE TRIGGER fault BEFORE INSERT ON monitor_events
        BEGIN SELECT RAISE(FAIL, 'owned edit fault'); END`);
      await runtime.tick(dir, root);
      pending.resolve({
        observations: [
          { title: 'B', summary: 'B', snapshotText: 'B', objectKey: 'objB' },
        ],
        nextState: { cursor: 2 },
      });
      await slow;
      expect(state().sourceState).toEqual({ cursor: 1 });
      client.exec('DROP TRIGGER fault');

      // A second runtime reconciles the edit (A is emitted) and admits C,
      // whose write fails, so C is retained in the outbox. Its source keeps
      // the baseline, so B still applies to it.
      const other = open();
      const otherRegistry = new SourceRegistry();
      otherRegistry.register({
        name: 'handoff-source',
        stateful: true,
        scopeSchema: { type: 'object' },
        observe: () =>
          Promise.resolve({
            observations: [
              {
                title: 'C',
                summary: 'C',
                snapshotText: 'C',
                objectKey: 'objC',
              },
            ],
            nextState: { cursor: 1 },
          }),
      });
      failSummary(other.client, 'C');
      await new AgentMonitorRuntime(other.store, otherRegistry, [
        claudeCodeAdapter,
      ]).tick(dir, root);
      expect(retrySummaries(client)).toEqual(['C']);
      repair(other.client, 'C');
      other.client.close();

      // The recovery tick drains C, then resumes B: one row counts both.
      clock.advance(600_000);
      const before = rows().length;
      await runtime.tick(dir, root);
      const after = rows();
      expect(after.slice(0, after.length - before)).toEqual([
        { result: 'triggered', observationData: { observed: 1, emitted: 2 } },
      ]);
      expect(eventSummaries(client)).toEqual(['A', 'C', 'B']);
    } finally {
      pending.resolve({ observations: [] });
    }
  });
});
