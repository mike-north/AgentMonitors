/**
 * A `throttle` cooldown discards what it observes (002 §4.2, issue #907): no
 * trailing event follows, and `monitor explain` says so with a count.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { SourceRegistry } from '../observation/registry.js';
import type { Observation, ObservationSource } from '../observation/types.js';
import { createDb } from '../storage/db.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

const START = new Date('2026-03-20T08:00:00Z');
const roots: string[] = [];
const clients: Database[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const client of clients.splice(0)) if (client.open) client.close();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  const root = mkdtempSync(path.join(tmpdir(), 'throttle-discard-'));
  roots.push(root);
  const monitorsDir = path.join(root, 'monitors');
  const file = path.join(monitorsDir, 'count', 'MONITOR.md');
  mkdirSync(path.dirname(file), { recursive: true });
  const edit = (suppressFor: string) => {
    writeFileSync(
      file,
      `---\nname: Count\nwatch:\n  type: counter\n  interval: 1s\nurgency: normal\nnotify:\n  strategy: throttle\n  suppress-for: ${suppressFor}\n---\nHandle it.\n`,
    );
  };
  edit('1m');
  const queue: Observation[] = [];
  const failure: { next?: string } = {};
  const source: ObservationSource = {
    name: 'counter',
    stateful: true,
    scopeSchema: {
      type: 'object',
      properties: { interval: { type: 'string' } },
    },
    observe: () => {
      const failed = failure.next;
      delete failure.next;
      return Promise.resolve({
        observations: queue.splice(0),
        nextState: {},
        ...(failed === undefined ? {} : { failure: failed }),
      });
    },
  };
  const open = () => {
    const db = createDb(path.join(root, 'state.sqlite'));
    const client = (db as unknown as { $client: Database }).$client;
    clients.push(client);
    const registry = new SourceRegistry();
    registry.register(source);
    const store = new RuntimeStore(db);
    const runtime = new AgentMonitorRuntime(store, registry, [
      claudeCodeAdapter,
    ]);
    return { client, store, runtime };
  };
  let current = open();
  const session = current.runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: 'lead',
      workspacePath: root,
    }),
  );
  let seconds = 0;
  return {
    edit,
    /** Advance the clock, then tick with the source reporting `value`. */
    async at(second: number, value?: number) {
      seconds = second;
      vi.setSystemTime(new Date(START.getTime() + seconds * 1000));
      if (value !== undefined) {
        const title = `count ${String(value)}`;
        queue.push({ title, snapshotText: title, objectKey: 'count' });
      }
      await current.runtime.tick(monitorsDir, root);
    },
    restart() {
      current.client.close();
      current = open();
    },
    queue,
    failure,
    notifyState: () => current.store.getMonitorState('count', root).notifyState,
    discards: (limit?: number) =>
      current.store.throttleDiscards('count', root, '1m', limit),
    titles: () =>
      current.store
        .listEvents({ sessionId: session.id })
        .map((event) => event.snapshotText)
        .sort(),
    async explain() {
      const report = await current.runtime.explainMonitor({
        monitorId: 'count',
        monitorsDir,
        workspacePath: root,
      });
      const stage = (id: string) =>
        report.stages.find((candidate) => candidate.id === id);
      return { report, stage };
    },
  };
}

it('discards cooldown changes for good and reports how many', async () => {
  const t = setup();
  await t.at(0, 2);
  await t.at(10, 3);
  await t.at(20, 4);

  const during = await t.explain();
  expect(during.stage('notify')).toMatchObject({
    status: 'pending',
    details: { discardedObservations: 2 },
  });
  expect(during.stage('notify')?.reason).toContain(
    'discarded, not delivered later; 2 observation(s)',
  );

  // The count is durable, and a quiet tick after the cooldown emits nothing.
  t.restart();
  await t.at(120);
  expect(t.titles()).toEqual(['count 2']);
  const after = await t.explain();
  expect(after.stage('notify')).toMatchObject({
    status: 'ok',
    details: { discardedObservations: 2 },
  });
  expect(after.stage('observation')?.reason).toContain(
    'throttle discarded 2 observation(s)',
  );
  expect(after.report.verdict.reason).not.toContain('genuinely');

  // The next emitted change starts a new count.
  await t.at(130, 5);
  expect(t.titles()).toEqual(['count 2', 'count 5']);
  const next = await t.explain();
  expect(next.stage('notify')?.details).toMatchObject({
    discardedObservations: 0,
  });
});

it('drops the count with the retired throttle policy on an edit', async () => {
  const t = setup();
  await t.at(0, 2);
  await t.at(10, 3);
  t.edit('1s');
  await t.at(20);

  const { stage } = await t.explain();
  expect(stage('notify')?.details).toBeUndefined();
  expect(stage('notify')?.reason).not.toContain('discarded');
});

it('counts discards from the emitting tick and leaves notify state as released readers know it', async () => {
  const t = setup();
  for (const title of ['count 3', 'count 4']) {
    t.queue.push({ title, snapshotText: title, objectKey: title });
  }
  // The pushed value is queued last: one emission, then two discards.
  await t.at(0, 2);
  await t.at(10, 5);

  expect(Object.keys(t.notifyState()).sort()).toEqual([
    'policyKey',
    'suppressedUntil',
  ]);
  expect((await t.explain()).stage('notify')?.details).toMatchObject({
    discardedObservations: 3,
  });
  // A scan that stops before the emitting row only knows a lower bound.
  expect(t.discards(1)).toEqual({ count: 1, truncated: true });
});

it('counts what a failed run discarded, and restarts after one that emitted', async () => {
  const t = setup();
  await t.at(0, 2);
  t.failure.next = 'timed out';
  await t.at(10, 3);
  expect(t.discards().count).toBe(1);

  // A failed run without observations changes nothing.
  t.failure.next = 'timed out';
  await t.at(20);
  expect(t.discards().count).toBe(1);

  // The cooldown is over, so this failed run emits its observation.
  t.failure.next = 'timed out';
  await t.at(70, 4);
  expect(t.titles()).toEqual(['count 2', 'count 4']);
  expect(t.discards().count).toBe(0);
});
