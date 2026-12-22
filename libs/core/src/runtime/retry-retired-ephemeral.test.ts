/**
 * A retired (cancelled or reaped) ephemeral monitor's retained retries are
 * still attempted, although no evaluation reaches that monitor again
 * (002 §2.7, issue #830). Their events reach only the declaring session, and
 * none once it has ended or expired (007 §4.4). A terminal one is reported
 * once and repaired like any other.
 *
 * Faults are real SQLite triggers on `monitor_events`.
 *
 * @see ../../../../docs/specs/002-runtime-delivery.md §2.7
 * @see https://www.sqlite.org/lang_createtrigger.html#raise
 */
import type { Database as BetterSQLiteClient } from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { SourceRegistry } from '../observation/registry.js';
import {
  createRetryDatabase,
  eventSummaries,
  stubClock,
} from './retry-fixture.test-support.js';
import { suspendUntil } from './session-liveness-test-support.js';
import { AgentMonitorRuntime } from './service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function setup() {
  const { root, monitorsDir, openDb } = createRetryDatabase(
    'agentmon-retry-retired-ephemeral-',
  );
  let observeCalls = 0;
  const open = () => {
    const { client, store } = openDb();
    const registry = new SourceRegistry();
    registry.register({
      name: 'one-shot',
      scopeSchema: { type: 'object' },
      observe() {
        observeCalls += 1;
        return Promise.resolve({
          observations: [{ title: 'A', summary: 'A', objectKey: 'A' }],
        });
      },
    });
    const runtime = new AgentMonitorRuntime(store, registry, [
      claudeCodeAdapter,
    ]);
    return { client, store, runtime };
  };
  return { root, monitorsDir, open, observeCalls: () => observeCalls };
}

function openSession(runtime: AgentMonitorRuntime, root: string, id: string) {
  return runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: id,
      workspacePath: root,
    }),
  );
}

function failWrites(client: BetterSQLiteClient) {
  client.exec(`CREATE TRIGGER fail_events BEFORE INSERT ON monitor_events BEGIN
    SELECT RAISE(ABORT, 'write failed'); END;`);
}

function repairWrites(client: BetterSQLiteClient) {
  client.exec('DROP TRIGGER fail_events');
}

function projections(client: BetterSQLiteClient) {
  return client.prepare('SELECT * FROM session_event_state').all();
}

/** One pending retry of an ephemeral watch, beside a sibling lead session. */
async function retainedEphemeralWork() {
  const clock = stubClock();
  const f = setup();
  const first = f.open();
  const owner = openSession(first.runtime, f.root, 'owner');
  openSession(first.runtime, f.root, 'sibling');
  const monitor = first.runtime.declareEphemeralMonitor({
    sessionId: owner.id,
    source: 'one-shot',
    scope: {},
    instruction: 'Inspect',
  });
  failWrites(first.client);
  await first.runtime.tick(f.monitorsDir, f.root);
  const scope = { monitorId: monitor.id, workspacePath: f.root };
  const retries = (store: typeof first.store) =>
    store.materializationRetrySummary(monitor.id, f.root);
  expect(retries(first.store)).toMatchObject({ pending: 1, terminal: 0 });
  return { clock, f, first, owner, monitor, scope, retries };
}

const recipients = (client: BetterSQLiteClient) =>
  (projections(client) as { session_id: string }[]).map((r) => r.session_id);

describe('retained work of a retired ephemeral monitor', () => {
  it.each(['cancel', 'dormant', 'suspended'] as const)(
    'reaches only the declaring session after %s and a restart',
    async (retirement) => {
      const { clock, f, first, owner, monitor, retries } =
        await retainedEphemeralWork();
      if (retirement === 'dormant') first.store.closeSession(owner.id);
      if (retirement === 'suspended')
        suspendUntil(
          first.store,
          owner.id,
          new Date(),
          new Date(Date.now() + DAY_MS),
        );
      // A suspended or dormant owner can have cancelled, or been reaped.
      first.runtime.cancelEphemeralMonitor(owner.id, monitor.id);
      openSession(first.runtime, f.root, 'later');
      repairWrites(first.client);
      first.client.close();
      clock.advance(2_000);

      const reopened = f.open();
      const tick = await reopened.runtime.tick(f.monitorsDir, f.root);

      expect(tick.emittedEventIds).toHaveLength(1);
      expect(tick.evaluatedMonitors).toEqual([monitor.id]);
      expect(tick.erroredObservations).toEqual([]);
      expect(eventSummaries(reopened.client, monitor.id)).toEqual(['A']);
      expect(recipients(reopened.client)).toEqual([owner.id]);
      expect(retries(reopened.store)).toMatchObject({
        pending: 0,
        terminal: 0,
      });
      // The retired watch is never observed again.
      expect(f.observeCalls()).toBe(1);
    },
  );

  it.each(['ended', 'expired'] as const)(
    'is recorded but reaches nobody once the declaring session has %s',
    async (end) => {
      const { clock, f, first, owner, monitor, retries } =
        await retainedEphemeralWork();
      if (end === 'ended') first.runtime.closeSession(owner.id);
      else
        suspendUntil(
          first.store,
          owner.id,
          new Date(Date.now() - DAY_MS),
          new Date(Date.now()),
        );
      repairWrites(first.client);
      clock.advance(2_000);

      await first.runtime.tick(f.monitorsDir, f.root);

      expect(first.store.findEphemeralMonitorById(monitor.id)?.status).toBe(
        'reaped',
      );
      expect(eventSummaries(first.client, monitor.id)).toEqual(['A']);
      expect(projections(first.client)).toEqual([]);
      expect(retries(first.store)).toMatchObject({ pending: 0 });
    },
  );

  it.each(['rearm', 'skip'] as const)(
    'becomes terminal when it keeps failing, and monitor retry %s clears it',
    async (repairVerb) => {
      const { clock, f, first, owner, monitor, scope, retries } =
        await retainedEphemeralWork();
      const { client, runtime, store } = first;
      runtime.cancelEphemeralMonitor(owner.id, monitor.id);
      for (let attempt = 0; retries(store)?.pending; attempt += 1) {
        expect(attempt).toBeLessThan(20);
        clock.advance(DAY_MS);
        await runtime.tick(f.monitorsDir, f.root);
      }
      expect(retries(store)).toMatchObject({ pending: 0, terminal: 1 });
      const blocked = await runtime.tick(f.monitorsDir, f.root);
      expect(blocked.erroredObservations).toEqual([
        {
          monitorId: monitor.id,
          message: expect.stringContaining('monitor retry rearm'),
        },
      ]);

      // Reported once: later ticks, and a restarted daemon, add nothing.
      const rows = () =>
        store.listObservationHistory({ monitorId: monitor.id, limit: 100 })
          .length;
      const reported = rows();
      const restarted = f.open();
      for (let i = 0; i < 3; i += 1) {
        clock.advance(2_000);
        for (const daemon of [runtime, restarted.runtime]) {
          const later = await daemon.tick(f.monitorsDir, f.root);
          expect(later.erroredObservations).toEqual([]);
        }
      }
      expect(rows()).toBe(reported);
      restarted.client.close();

      repairWrites(client);
      const retryId = retries(store)?.records[0]?.id ?? '';
      if (repairVerb === 'rearm') {
        runtime.rearmMaterializationRetry({ ...scope, retryId });
        clock.advance(DAY_MS);
        await runtime.tick(f.monitorsDir, f.root);
        expect(eventSummaries(client)).toEqual(['A']);
      } else {
        runtime.skipMaterializationRetry({ ...scope, retryId });
        expect(
          store.outstandingUnretainedObservationLoss(monitor.id, f.root),
        ).toMatchObject({ count: 1 });
        expect(eventSummaries(client)).toEqual([]);
      }
      expect(retries(store)).toMatchObject({ pending: 0, terminal: 0 });
      expect(recipients(client)).toEqual(
        repairVerb === 'rearm' ? [owner.id] : [],
      );
    },
  );
});
