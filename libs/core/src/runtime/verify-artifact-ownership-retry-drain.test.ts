/**
 * Retained materialization work for a verify artifact is dropped, not
 * drained, once the artifact's cleanup authority is in effect (002 §2.7,
 * §2.8; issue #562). A retry row is held emission that was admitted before
 * authority took effect: retraction removes only events, so without this
 * boundary the retained scratch observation would materialize after cleanup
 * and reach a later lead session. The drop runs before the drain's terminal
 * and backoff checks, so a dropped row never holds back newer legitimate work.
 *
 * Every case uses a real runtime over an on-disk SQLite database. Write
 * failures are real SQLite triggers on `monitor_events`, which leave the
 * observation in the retry outbox exactly as a production failure does; a
 * trigger on `materialization_retry_outbox` makes the drop itself fail.
 *
 * @see ../../../../docs/specs/002-runtime-delivery.md §2.7, §2.8, §15 `materialization_retry_outbox`
 * @see https://www.sqlite.org/lang_createtrigger.html#raise
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Database as BetterSQLiteClient } from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { SourceRegistry } from '../observation/registry.js';
import {
  RETRY_START_MS,
  artifactObservation as observation,
  createRetryDatabase,
  eventSummaries,
  pollSetup,
  stubClock,
  writeArtifactMonitor,
  type PollFixture,
} from './retry-fixture.test-support.js';
import { AgentMonitorRuntime } from './service.js';
import { MATERIALIZATION_RETRY_DELAYS_MS } from './types.js';

const MONITOR_ID = 'm';
const TEMP_PREFIX = 'agentmon-artifact-retry-';
const RUN = 'abcdef012345';
const OTHER_RUN = '0123456789ab';

function scratchKey(root: string, run: string): string {
  return path.join(root, 'logs', `agentmonitors-verify-${run}.md`);
}

function retryCount(client: BetterSQLiteClient): number {
  return (
    client
      .prepare<
        [],
        { n: number }
      >('SELECT count(*) AS n FROM materialization_retry_outbox')
      .get()?.n ?? 0
  );
}

function erroredHistoryCount(client: BetterSQLiteClient): number {
  return (
    client
      .prepare<
        [],
        { n: number }
      >("SELECT count(*) AS n FROM observation_history WHERE result = 'errored'")
      .get()?.n ?? 0
  );
}

/** Summaries of the events projected into one session. */
function projectedSummaries(
  client: BetterSQLiteClient,
  sessionId: string,
): string[] {
  return client
    .prepare<[string], { summary: string }>(
      `SELECT e.summary AS summary FROM session_event_state s
       JOIN monitor_events e ON e.id = s.event_id
       WHERE s.session_id = ? ORDER BY e.sequence`,
    )
    .all(sessionId)
    .map(({ summary }) => summary);
}

function failSummary(client: BetterSQLiteClient, summary: string): void {
  client.exec(`CREATE TRIGGER fail_${summary}
    BEFORE INSERT ON monitor_events WHEN NEW.summary = '${summary}' BEGIN
    SELECT RAISE(ABORT, '${summary} write failed'); END;`);
}

function repair(client: BetterSQLiteClient, summary: string): void {
  client.exec(`DROP TRIGGER fail_${summary}`);
}

/** Make every removal of a retained retry row fail, as a storage fault would. */
function failOutboxDelete(client: BetterSQLiteClient): void {
  client.exec(`CREATE TRIGGER fail_outbox_delete
    BEFORE DELETE ON materialization_retry_outbox BEGIN
    SELECT RAISE(ABORT, 'outbox delete failed'); END;`);
}

function repairOutboxDelete(client: BetterSQLiteClient): void {
  client.exec('DROP TRIGGER fail_outbox_delete');
}

function openSession(
  runtime: AgentMonitorRuntime,
  workspacePath: string,
  hostSessionId: string,
) {
  return runtime.openSession(
    claudeCodeAdapter.createSessionInput({ hostSessionId, workspacePath }),
  );
}

/** Register a run's artifact with an active owner session in `workspacePath`. */
function registerArtifact(
  runtime: AgentMonitorRuntime,
  workspacePath: string,
  run: string,
  objectKey: string,
) {
  const owner = openSession(runtime, workspacePath, `owner-${run}`);
  runtime.registerVerifyArtifact({
    runId: run,
    ownerSessionId: owner.id,
    workspacePath,
    monitorId: MONITOR_ID,
    objectKey,
  });
  return owner;
}

describe('the tick drain drops retained work for a retired verify artifact', () => {
  it('drops a retained retry whose cleanup took effect after it was queued; later input proceeds', async () => {
    const clock = stubClock();
    const f = pollSetup(TEMP_PREFIX, MONITOR_ID, (root) => [
      [{ summary: 'S', objectKey: scratchKey(root, RUN) }],
      [{ summary: 'B', objectKey: 'B' }],
    ]);
    registerArtifact(f.runtime, f.root, RUN, scratchKey(f.root, RUN));
    failSummary(f.client, 'S');

    // The scratch observation is admitted while the owner is in its proof
    // phase, and its write fails: it is retained in the outbox.
    await f.runtime.tick(f.monitorsDir, f.root);
    expect(retryCount(f.client)).toBe(1);
    expect(eventSummaries(f.client)).toEqual([]);

    // Cleanup authority takes effect after the row was queued. The write
    // fault is repaired, so only the drain filter keeps it from materializing.
    f.runtime.requestVerifyArtifactCleanup({ runId: RUN });
    repair(f.client, 'S');
    const later = openSession(f.runtime, f.root, 'later');
    const erroredBefore = erroredHistoryCount(f.client);

    clock.advance(2_000);
    const result = await f.runtime.tick(f.monitorsDir, f.root);

    expect(eventSummaries(f.client)).toEqual(['B']);
    expect(projectedSummaries(f.client, later.id)).toEqual(['B']);
    expect(retryCount(f.client)).toBe(0);
    // The drop is the requested cleanup: nothing is reported or recorded.
    expect(result.erroredObservations).toEqual([]);
    expect(result.skippedMonitors).toEqual([]);
    expect(erroredHistoryCount(f.client)).toBe(erroredBefore);
    expect(f.observeCalls()).toBe(2);
  });

  it('a terminal retry for a retired artifact no longer pauses its monitor', async () => {
    const clock = stubClock();
    const f = pollSetup(TEMP_PREFIX, MONITOR_ID, (root) => [
      [{ summary: 'S', objectKey: scratchKey(root, RUN) }],
      [{ summary: 'B', objectKey: 'B' }],
    ]);
    registerArtifact(f.runtime, f.root, RUN, scratchKey(f.root, RUN));
    failSummary(f.client, 'S');

    // Fail every automatic attempt until the retry is terminal; the monitor
    // stays paused behind it and its source is asked only once. Each step
    // waits out exactly one backoff, so the owner (about 8 minutes in) is
    // still well inside its dormancy window and authority is not yet derived.
    await f.runtime.tick(f.monitorsDir, f.root);
    for (const delay of MATERIALIZATION_RETRY_DELAYS_MS) {
      clock.advance(delay + 1_000);
      await f.runtime.tick(f.monitorsDir, f.root);
    }
    const [retry] = f.store.listMaterializationRetries({
      monitorId: MONITOR_ID,
    });
    expect(retry?.status).toBe('terminal');
    expect(f.observeCalls()).toBe(1);

    // The fault is left in place: only the drop can unblock the monitor.
    f.runtime.requestVerifyArtifactCleanup({ runId: RUN });
    const erroredBefore = erroredHistoryCount(f.client);
    const result = await f.runtime.tick(f.monitorsDir, f.root);

    expect(retryCount(f.client)).toBe(0);
    expect(eventSummaries(f.client)).toEqual(['B']);
    expect(result.erroredObservations).toEqual([]);
    expect(erroredHistoryCount(f.client)).toBe(erroredBefore);
    expect(f.observeCalls()).toBe(2);
  });

  it('continues with the next retained row after a drop: the legitimate suffix drains before newer input', async () => {
    const clock = stubClock();
    const f = pollSetup(TEMP_PREFIX, MONITOR_ID, (root) => [
      [
        { summary: 'S', objectKey: scratchKey(root, RUN) },
        { summary: 'L', objectKey: 'L' },
      ],
      [{ summary: 'B', objectKey: 'B' }],
    ]);
    registerArtifact(f.runtime, f.root, RUN, scratchKey(f.root, RUN));
    failSummary(f.client, 'S');

    // S's write fails, so S and the legitimate L behind it are both retained.
    await f.runtime.tick(f.monitorsDir, f.root);
    expect(retryCount(f.client)).toBe(2);

    f.runtime.requestVerifyArtifactCleanup({ runId: RUN });
    repair(f.client, 'S');
    clock.advance(2_000);
    await f.runtime.tick(f.monitorsDir, f.root);

    // S is dropped, L completes from the outbox, and only then is the source
    // asked for B (002 §2.7: the drain continues with the next row).
    expect(eventSummaries(f.client)).toEqual(['L', 'B']);
    expect(retryCount(f.client)).toBe(0);
    expect(f.observeCalls()).toBe(2);
  });

  it('reports a failed discard as a blocked drain, keeps the row, and lets other monitors run', async () => {
    const clock = stubClock();
    const f = pollSetup(TEMP_PREFIX, MONITOR_ID, (root) => [
      [{ summary: 'S', objectKey: scratchKey(root, RUN) }],
      [{ summary: 'B', objectKey: 'B' }],
    ]);
    // A sibling monitor in the same tick, emitting one new item per call.
    const SIBLING = 'z-sibling';
    let siblingCalls = 0;
    f.registry.register({
      name: 'sibling-poll',
      scopeSchema: { type: 'object' },
      observe(): Promise<ObservationResult> {
        siblingCalls += 1;
        const summary = `N${String(siblingCalls)}`;
        return Promise.resolve({
          observations: [observation({ summary, objectKey: summary })],
        });
      },
    });
    writeArtifactMonitor(f.monitorsDir, 'sibling-poll', SIBLING);
    registerArtifact(f.runtime, f.root, RUN, scratchKey(f.root, RUN));
    failSummary(f.client, 'S');
    await f.runtime.tick(f.monitorsDir, f.root);
    expect(retryCount(f.client)).toBe(1);
    expect(siblingCalls).toBe(1);

    // Authority takes effect and the event fault is repaired, but removing
    // the outbox row fails: the discard itself cannot commit.
    f.runtime.requestVerifyArtifactCleanup({ runId: RUN });
    repair(f.client, 'S');
    failOutboxDelete(f.client);
    const erroredBefore = erroredHistoryCount(f.client);
    clock.advance(2_000);
    const result = await f.runtime.tick(f.monitorsDir, f.root);

    // The failure is contained to this monitor, as a failed drain attempt is.
    expect(result.erroredObservations).toEqual([
      {
        monitorId: MONITOR_ID,
        message: expect.stringContaining('outbox delete failed') as string,
      },
    ]);
    expect(erroredHistoryCount(f.client)).toBe(erroredBefore + 1);
    expect(siblingCalls).toBe(2);
    // The row stays in place, and nothing newer passes it.
    expect(retryCount(f.client)).toBe(1);
    expect(f.observeCalls()).toBe(1);
    expect(eventSummaries(f.client, MONITOR_ID)).toEqual([]);

    // Once the fault clears, the next drain discards it and newer input follows.
    repairOutboxDelete(f.client);
    clock.advance(2_000);
    await f.runtime.tick(f.monitorsDir, f.root);
    expect(retryCount(f.client)).toBe(0);
    expect(eventSummaries(f.client, MONITOR_ID)).toEqual(['B']);
    expect(f.observeCalls()).toBe(2);
  });

  it('records retries drained before a failed discard ahead of its errored row (002 §2.7)', async () => {
    const clock = stubClock();
    const f = pollSetup(TEMP_PREFIX, MONITOR_ID, (root) => [
      [
        { summary: 'L', objectKey: 'L' },
        { summary: 'S', objectKey: scratchKey(root, RUN) },
      ],
      [{ summary: 'B', objectKey: 'B' }],
    ]);
    registerArtifact(f.runtime, f.root, RUN, scratchKey(f.root, RUN));
    failSummary(f.client, 'L');
    await f.runtime.tick(f.monitorsDir, f.root);
    expect(retryCount(f.client)).toBe(2);

    // L completes; removing S's row fails, so S's discard cannot commit.
    f.runtime.requestVerifyArtifactCleanup({ runId: RUN });
    repair(f.client, 'L');
    f.client.exec(`CREATE TRIGGER fail_s_delete
      BEFORE DELETE ON materialization_retry_outbox
      WHEN json_extract(OLD.envelope, '$.observation.summary') = 'S' BEGIN
      SELECT RAISE(ABORT, 'outbox delete failed'); END;`);
    const before = f.runtime.listObservationHistory({ monitorId: MONITOR_ID });
    clock.advance(2_000);
    await f.runtime.tick(f.monitorsDir, f.root);
    const after = f.runtime.listObservationHistory({ monitorId: MONITOR_ID });
    expect(
      after
        .slice(0, after.length - before.length)
        .map(({ result, observationData }) => ({ result, observationData })),
    ).toEqual([
      {
        result: 'errored',
        observationData: {
          error: expect.stringContaining('could not be discarded') as string,
        },
      },
      { result: 'triggered', observationData: { observed: 0, emitted: 1 } },
    ]);
    expect(eventSummaries(f.client, MONITOR_ID)).toEqual(['L']);
  });

  /**
   * Controls: the drop is exact. Each retained retry below has no cleanup
   * authority of its own, so it drains and materializes normally, even when
   * another artifact's authority is in effect.
   */
  it.each([
    {
      name: 'an unregistered scratch-looking key',
      key: (root: string) => scratchKey(root, OTHER_RUN),
      arrange: (f: PollFixture) => {
        registerArtifact(f.runtime, f.root, RUN, scratchKey(f.root, RUN));
        f.runtime.requestVerifyArtifactCleanup({ runId: RUN });
      },
    },
    {
      name: 'the same key registered and retired in a foreign workspace',
      key: (root: string) => scratchKey(root, RUN),
      arrange: (f: PollFixture) => {
        const foreign = path.join(f.root, 'foreign');
        mkdirSync(foreign);
        registerArtifact(f.runtime, foreign, RUN, scratchKey(f.root, RUN));
        f.runtime.requestVerifyArtifactCleanup({ runId: RUN });
      },
    },
    {
      name: 'a real path beside a retired artifact',
      key: (root: string) => path.join(root, 'notes.md'),
      arrange: (f: PollFixture) => {
        registerArtifact(f.runtime, f.root, RUN, scratchKey(f.root, RUN));
        f.runtime.requestVerifyArtifactCleanup({ runId: RUN });
      },
    },
    {
      name: 'a registered artifact whose authority is not yet in effect',
      key: (root: string) => scratchKey(root, RUN),
      arrange: (f: PollFixture) => {
        // The owner is active and has not requested cleanup: proof phase.
        registerArtifact(f.runtime, f.root, RUN, scratchKey(f.root, RUN));
      },
    },
  ])(
    'still materializes a retained retry for $name',
    async ({ key, arrange }) => {
      const clock = stubClock();
      const f = pollSetup(TEMP_PREFIX, MONITOR_ID, (root) => [
        [{ summary: 'S', objectKey: key(root) }],
        [{ summary: 'B', objectKey: 'B' }],
      ]);
      failSummary(f.client, 'S');
      await f.runtime.tick(f.monitorsDir, f.root);
      expect(retryCount(f.client)).toBe(1);

      arrange(f);
      repair(f.client, 'S');
      clock.advance(2_000);
      await f.runtime.tick(f.monitorsDir, f.root);

      expect(eventSummaries(f.client)).toEqual(['S', 'B']);
      expect(retryCount(f.client)).toBe(0);
    },
  );
});

describe('the watcher drain drops retained work for a retired verify artifact', () => {
  it('drops the retired retry before its next pull, then pulls newer input', async () => {
    stubClock('real-time');
    const { root, monitorsDir, openDb } = createRetryDatabase(TEMP_PREFIX);
    writeArtifactMonitor(monitorsDir, 'artifact-watch', MONITOR_ID);
    const { client, store } = openDb();
    const key = scratchKey(root, RUN);
    const pulls: string[][] = [];
    const registry = new SourceRegistry();
    registry.register({
      name: 'artifact-watch',
      scopeSchema: { type: 'object' },
      observe: () => Promise.resolve({ observations: [] }),
      watchMode: 'pull',
      async *watch(_config, context) {
        for (const item of [
          { summary: 'S', objectKey: key },
          { summary: 'B', objectKey: 'B' },
        ]) {
          pulls.push(eventSummaries(client));
          yield {
            observations: [observation(item)],
            nextState: { after: item.summary },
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
    registerArtifact(runtime, root, RUN, key);
    failSummary(client, 'S');
    let cleanedUp = false;
    const handle = await runtime.watchMonitors(monitorsDir, root, {
      onError: () => {
        // Once S is durably retained, cleanup takes effect and the write
        // fault is repaired, before the watcher's next drain attempt.
        if (!cleanedUp && retryCount(client) === 1) {
          cleanedUp = true;
          runtime.requestVerifyArtifactCleanup({ runId: RUN });
          repair(client, 'S');
        }
      },
    });
    try {
      await vi.waitFor(() => expect(eventSummaries(client)).toEqual(['B']), {
        timeout: 10_000,
        interval: 50,
      });
      expect(cleanedUp).toBe(true);
      expect(retryCount(client)).toBe(0);
      // B was pulled only after the outbox emptied, and S never materialized.
      expect(pulls).toEqual([[], []]);
    } finally {
      await handle.stop();
    }
    expect(eventSummaries(client)).toEqual(['B']);
  }, 20_000);
});

describe('retry completion re-checks authority under the writer lock', () => {
  it('never materializes a retired artifact whose cleanup a second writer records after the drain read it', async () => {
    const clock = stubClock();
    const f = pollSetup(TEMP_PREFIX, MONITOR_ID, (root) => [
      [{ summary: 'S', objectKey: scratchKey(root, RUN) }],
      [{ summary: 'B', objectKey: 'B' }],
    ]);
    const early = openSession(f.runtime, f.root, 'early');
    const owner = registerArtifact(
      f.runtime,
      f.root,
      RUN,
      scratchKey(f.root, RUN),
    );
    failSummary(f.client, 'S');
    await f.runtime.tick(f.monitorsDir, f.root);
    expect(retryCount(f.client)).toBe(1);
    repair(f.client, 'S');
    const later = openSession(f.runtime, f.root, 'later');

    // A second runtime over its own connection to the same database file
    // (another process, or an in-process CLI path) records cleanup after the
    // drain decided to keep the row and before its completion commits.
    const second = f.openDb();
    const otherWriter = new AgentMonitorRuntime(
      second.store,
      new SourceRegistry(),
      [claudeCodeAdapter],
    );
    const complete = f.store.completeMaterializationRetry.bind(f.store);
    let interleaved = false;
    vi.spyOn(f.store, 'completeMaterializationRetry').mockImplementation(
      (...args) => {
        if (!interleaved) {
          interleaved = true;
          otherWriter.requestVerifyArtifactCleanup({ runId: RUN });
        }
        return complete(...args);
      },
    );
    clock.advance(2_000);
    const result = await f.runtime.tick(f.monitorsDir, f.root);

    expect(interleaved).toBe(true);
    expect(f.runtime.listVerifyArtifacts(f.root)[0]?.cleanupCause).toBe(
      'owner-request',
    );
    // S never materializes, so it reaches no lead session.
    expect(eventSummaries(f.client)).toEqual(['B']);
    for (const session of [early, owner, later]) {
      expect(projectedSummaries(f.client, session.id)).not.toContain('S');
    }
    expect(retryCount(f.client)).toBe(0);
    expect(result.erroredObservations).toEqual([]);
  });
});

describe('the outbox discard re-checks authority itself', () => {
  it('leaves a retry untouched when its artifact has no cleanup authority', async () => {
    stubClock();
    const f = pollSetup(TEMP_PREFIX, MONITOR_ID, (root) => [
      [{ summary: 'S', objectKey: scratchKey(root, RUN) }],
    ]);
    registerArtifact(f.runtime, f.root, RUN, scratchKey(f.root, RUN));
    failSummary(f.client, 'S');
    await f.runtime.tick(f.monitorsDir, f.root);
    const [retry] = f.store.listMaterializationRetries({
      monitorId: MONITOR_ID,
    });
    expect(retry).toBeDefined();

    // Proof phase: authority is not in effect, so the store refuses.
    expect(f.store.discardRetiredVerifyArtifactRetry(retry?.id ?? '')).toBe(
      false,
    );
    expect(retryCount(f.client)).toBe(1);

    f.runtime.requestVerifyArtifactCleanup({ runId: RUN });
    expect(f.store.discardRetiredVerifyArtifactRetry(retry?.id ?? '')).toBe(
      true,
    );
    expect(retryCount(f.client)).toBe(0);
    // A second discard finds nothing to remove.
    expect(f.store.discardRetiredVerifyArtifactRetry(retry?.id ?? '')).toBe(
      false,
    );
  });
});

describe('a key registered at the store that is not a verify scratch key', () => {
  // Regression: completion's authority re-check lacked the scratch-key
  // requirement the drain filter applies, so a retained retry for a real path
  // registered through the store's public API was silently discarded while a
  // fresh observation of the same path still materialized.
  it('keeps its retained retry: filter, completion and discard share one predicate', async () => {
    const clock = stubClock();
    const T0 = new Date(RETRY_START_MS);
    const f = pollSetup(TEMP_PREFIX, MONITOR_ID, () => [
      [{ summary: 'R1', objectKey: 'real.md' }],
      [{ summary: 'R2', objectKey: 'real.md' }],
    ]);
    const owner = openSession(f.runtime, f.root, 'owner');
    // The store's public API does not validate the key; the runtime's does.
    f.store.registerVerifyArtifact({
      runId: RUN,
      ownerSessionId: owner.id,
      workspacePath: f.root,
      monitorId: MONITOR_ID,
      objectKey: 'real.md',
      registeredAt: T0,
    });
    failSummary(f.client, 'R1');
    await f.runtime.tick(f.monitorsDir, f.root);
    expect(retryCount(f.client)).toBe(1);
    const erroredBefore = erroredHistoryCount(f.client);

    f.store.recordVerifyArtifactCleanup(RUN, 'owner-request', T0);
    repair(f.client, 'R1');
    clock.advance(2_000);
    const result = await f.runtime.tick(f.monitorsDir, f.root);

    expect(eventSummaries(f.client)).toEqual(['R1', 'R2']);
    expect(retryCount(f.client)).toBe(0);
    expect(result.erroredObservations).toEqual([]);
    expect(erroredHistoryCount(f.client)).toBe(erroredBefore);
  });
});
