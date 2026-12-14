/**
 * Accepted #556 / 002 §2.4 / §4.6: effective edits fence actual durable watch
 * batch admission. A batch that meets a closed gate waits unadmitted, with no
 * newer pull, until reconciliation reopens the gate or the watcher is stopped.
 */
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { createDb } from '../storage/db.js';
import { claudeCodeAdapter } from '../adapter/claude.js';
import * as monitorParser from '../parser/parse-monitor.js';
import { SourceRegistry } from '../observation/registry.js';
import type {
  Observation,
  ObservationContext,
  ObservationResult,
  ObservationSource,
} from '../observation/types.js';
import { AgentMonitorRuntime } from './service.js';
import { sourceAdmissionFor } from './source-admission.js';
import { RuntimeStore } from './store.js';
import { notifyPolicyKey } from './notify-policy.js';

/** Holds have not settled when the effective policy is edited. */
const START = new Date('2026-03-20T08:00:00Z');
const DEBOUNCE = 'notify:\n  strategy: debounce\n  settle-for: 10s\n';
const ROLLUP = "notify:\n  strategy: rollup\n  window: '0 0 1 1 *'\n";
const roots: string[] = [];
const clients: Database[] = [];
const handles: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop();
  vi.useRealTimers();
  for (const client of clients.splice(0)) if (client.open) client.close();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** Explicit microtask turns expose the real serialization chain without clock-based races. */
async function turns() {
  for (let i = 0; i < 24; i++) await Promise.resolve();
}

/** Own the SQLite file, authored definition, lead hook files, source and cancellation. */
function fixture(policy = DEBOUNCE, urgency = 'normal') {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  const root = mkdtempSync(path.join(tmpdir(), 'notify-boundaries-'));
  roots.push(root);
  const monitors = path.join(root, 'monitors');
  const file = path.join(monitors, 'held', 'MONITOR.md');
  mkdirSync(path.dirname(file), { recursive: true });
  const queue: Observation[] = [
    { title: 'A', snapshotText: 'A', objectKey: 'obj' },
  ];
  let context: ObservationContext | undefined;
  let releaseBatch:
    | ((value: IteratorResult<ObservationResult>) => void)
    | undefined;
  /** Wakes callers waiting for the watcher's next pull, i.e. full admission of the prior batch. */
  const pullWaiters: (() => void)[] = [];
  let calls = 0;
  let finishImmediately = false;
  const source: ObservationSource = {
    name: 'boundary-source',
    stateful: true,
    scopeSchema: {
      type: 'object',
      properties: { interval: { type: 'string' } },
    },
    async observe() {
      calls++;
      return { observations: queue.splice(0), nextState: { cursor: 1 } };
    },
    watchMode: 'pull',
    watch(_config, ctx) {
      context = ctx;
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        next(): Promise<IteratorResult<ObservationResult>> {
          for (const wake of pullWaiters.splice(0)) wake();
          if (finishImmediately || ctx.signal?.aborted)
            return Promise.resolve({ done: true, value: undefined });
          return new Promise((resolve) => {
            releaseBatch = resolve;
            ctx.signal?.addEventListener(
              'abort',
              () => resolve({ done: true, value: undefined }),
              { once: true },
            );
          });
        },
      };
    },
  };
  const registry = new SourceRegistry();
  registry.register(source);
  function open() {
    const db = createDb(path.join(root, 'state.sqlite'));
    // Test-only native driver access injects real SQLite failures, never fake store results.
    const client = (db as unknown as { $client: Database }).$client;
    clients.push(client);
    const store = new RuntimeStore(db);
    return {
      client,
      store,
      runtime: new AgentMonitorRuntime(store, registry, [claudeCodeAdapter]),
    };
  }
  let current = open();
  const lead = current.runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: 'lead',
      workspacePath: root,
    }),
  );
  const foreignRoot = path.join(root, 'foreign');
  mkdirSync(foreignRoot);
  const foreign = current.runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: 'foreign',
      workspacePath: foreignRoot,
    }),
  );
  let interval = '1h';
  function edit(next = policy, band = urgency, body = 'Captured instructions') {
    writeFileSync(
      file,
      `---\nwatch:\n  type: boundary-source\n  interval: ${interval}\nurgency: ${band}\nbaseline-strategy: incremental\n${next}---\n${body}\n`,
    );
    const monitor = monitorParser.parseMonitor(
      readFileSync(file, 'utf8'),
      file,
    ).monitor;
    if (!monitor) throw new Error('Invalid test definition');
    return monitor;
  }
  edit();
  const state = () => current.store.getMonitorState('held', root);
  const rows = () =>
    current.client
      .prepare('SELECT summary FROM monitor_events ORDER BY rowid')
      .pluck()
      .all();
  return {
    root,
    queue,
    edit,
    source,
    lead,
    foreign,
    state,
    rows,
    get current() {
      return current;
    },
    get calls() {
      return calls;
    },
    get pullPending() {
      return releaseBatch !== undefined;
    },
    tick: () => current.runtime.tick(monitors, root),
    startEditTick() {
      const started = Promise.withResolvers<undefined>();
      const result = Promise.withResolvers<ObservationResult>();
      registry.register({
        name: 'sibling-poll',
        stateful: false,
        scopeSchema: { type: 'object' },
        observe() {
          started.resolve(undefined);
          return result.promise;
        },
      });
      // This monitor sorts before held, so its source can suspend the edit tick.
      writeFileSync(
        path.join(monitors, 'a-sibling.md'),
        '---\nwatch:\n  type: sibling-poll\n---\nSibling poll\n',
      );
      return {
        started: started.promise,
        finishPoll: () => result.resolve({ observations: [] }),
        done: this.tick(),
      };
    },
    reopen() {
      current.client.close();
      context = undefined;
      releaseBatch = undefined;
      current = open();
    },
    hook(session = lead) {
      return JSON.parse(readFileSync(session.hookStatePath, 'utf8'));
    },
    async watch(complete = false) {
      finishImmediately = complete;
      interval = '0s';
      writeFileSync(
        file,
        readFileSync(file, 'utf8').replace('interval: 1h', 'interval: 0s'),
      );
      const handle = await current.runtime.watchMonitors(monitors, root);
      handles.push(handle);
      await turns();
      expect(context).toBeDefined();
      return handle;
    },
    /**
     * Answer the watcher's outstanding pull with one batch. The returned promise
     * settles once the batch is fully admitted (the watcher pulls again) or the
     * watcher is aborted with the batch still unadmitted.
     */
    send(batch: ObservationResult): Promise<void> {
      const release = releaseBatch;
      if (!release || !context)
        throw new Error('Actual watcher is not waiting');
      releaseBatch = undefined;
      const signal = context.signal;
      const settled = new Promise<void>((resolve) => {
        pullWaiters.push(resolve);
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      release({ done: false, value: batch });
      return settled;
    },
    /** The watcher is parked on an admission wait. */
    gated() {
      return sourceAdmissionFor(current.runtime)
        .snapshot()
        .some(
          ({ scope, waiting }) =>
            scope.workspacePath === root &&
            scope.monitorId === 'held' &&
            waiting,
        );
    },
    /** Suspend after the owner finds an open gate, before it rechecks permission. */
    pauseWatchAtGate() {
      const admission = sourceAdmissionFor(current.runtime);
      const wait = admission.waitForWatchDefinition.bind(admission);
      const ready = Promise.withResolvers<undefined>();
      const resume = Promise.withResolvers<undefined>();
      const spy = vi
        .spyOn(admission, 'waitForWatchDefinition')
        .mockImplementationOnce(async (...args) => {
          await wait(...args);
          ready.resolve(undefined);
          await resume.promise;
        });
      return {
        ready: ready.promise,
        resume() {
          spy.mockRestore();
          resume.resolve(undefined);
        },
      };
    },
    /** A baseline-only batch: no observations, a new restart baseline. */
    sendBaseline() {
      return this.send({ observations: [], nextState: { cursor: 999 } });
    },
    /** An observation batch that leaves the restart baseline unchanged. */
    sendC() {
      return this.send({
        observations: [{ title: 'C', snapshotText: 'C', objectKey: 'obj' }],
      });
    },
    fault() {
      current.client.exec(
        "CREATE TRIGGER reject_a BEFORE INSERT ON monitor_events WHEN NEW.summary = 'A' BEGIN SELECT RAISE(FAIL, 'owned drain fault'); END",
      );
    },
    recover() {
      current.client.exec('DROP TRIGGER reject_a');
    },
  };
}

for (const restart of [false, true]) {
  it(`immediate escalation grant edit drains captured high work before the source is due, restart=${restart}`, async () => {
    const f = fixture('', 'low..high');
    f.queue[0] = {
      title: 'A',
      snapshotText: 'A',
      objectKey: 'obj',
      salience: 'high',
    };
    await f.tick();
    expect(f.state().notifyState.pendingDebounce?.observations).toHaveLength(1);
    f.edit('', 'normal..high', 'New instructions');
    if (restart) f.reopen();
    const result = await f.tick();
    expect(result.emittedEventIds).toHaveLength(1);
    expect(f.state().notifyState.pendingDebounce).toBeUndefined();
    expect(f.calls).toBe(1);
    expect(
      f.current.store.listEvents({ sessionId: f.lead.id })[0],
    ).toMatchObject({ body: 'Captured instructions', urgency: 'high' });
    expect(f.state().lastObservationAt?.toISOString()).toBe(
      START.toISOString(),
    );
  });
}

it('policy identity includes escalation in throttle and preserves scalar/equivalent controls', () => {
  const f = fixture();
  const throttle = 'notify:\n  strategy: throttle\n  suppress-for: 1m\n';
  expect(notifyPolicyKey(f.edit(throttle, 'low..high'))).not.toBe(
    notifyPolicyKey(f.edit(throttle, 'normal..high')),
  );
  expect(notifyPolicyKey(f.edit(throttle, 'low'))).toBe(
    notifyPolicyKey(f.edit(throttle, 'high')),
  );
  expect(notifyPolicyKey(f.edit(throttle, 'normal', 'Old'))).toBe(
    notifyPolicyKey(f.edit(throttle.replace('1m', '60s'), 'normal', 'New')),
  );
});

for (const edit of ['rollup', 'failed drain'] as const) {
  it(`public tick reconciles a concurrent ${edit} before admitting the arriving watch batch`, async () => {
    const f = fixture();
    await f.tick();
    const watcher = await f.watch();
    if (edit === 'failed drain') {
      vi.setSystemTime(new Date(START.getTime() + 11_000));
      f.edit('');
      f.fault();
    } else {
      f.edit(ROLLUP);
    }

    const reconciliation = f.startEditTick();
    await reconciliation.started;
    reconciliation.finishPoll();
    // Let the sibling poll begin settling before the watcher produces C.
    for (let turn = 0; turn < 3; turn++) await Promise.resolve();
    const admitted =
      edit === 'failed drain'
        ? f.send({
            observations: [{ title: 'C', snapshotText: 'C', objectKey: 'obj' }],
            nextState: { cursor: 2 },
          })
        : f.sendC();
    const tick = await reconciliation.done;

    if (edit === 'failed drain') {
      await turns();
      expect(tick.erroredObservations).toEqual([
        {
          monitorId: 'held',
          message:
            'Notify edit blocked; accepted holds retained: owned drain fault',
        },
      ]);
      expect(f.rows()).toEqual([]);
      expect(f.state().sourceState).toEqual({ cursor: 1 });
      expect(
        f
          .state()
          .notifyState.pendingDebounce?.observations.map(
            ({ observation }) => observation.title,
          ),
      ).toEqual(['A']);
      expect(
        f.current.store.listMaterializationRetries({
          workspacePath: f.root,
          monitorId: 'held',
        }),
      ).toEqual([]);
      await watcher.stop();
      await admitted;
    } else {
      await admitted;
      expect(tick.erroredObservations).toEqual([]);
      expect(f.rows()).toEqual(['A']);
      expect(
        f
          .state()
          .notifyState.pendingRollup?.observations.map(
            ({ observation }) => observation.title,
          ),
      ).toEqual(['C']);
    }
  });
}

it('waits for a rollup edit to reconcile before pulling a new batch', async () => {
  const f = fixture('');
  await f.watch();
  const nextPull = f.send({ observations: [] });
  f.edit(ROLLUP);
  await turns();

  // A premature pull would deliver C under the previously published policy.
  if (f.pullPending) {
    void f.sendC();
    await turns();
  }
  expect(f.rows()).toEqual([]);
  expect(f.pullPending).toBe(false);

  expect((await f.tick()).erroredObservations).toEqual([]);
  await nextPull;
  await f.sendC();
  expect(f.rows()).toEqual([]);
  expect(
    f
      .state()
      .notifyState.pendingRollup?.observations.map(
        ({ observation }) => observation.title,
      ),
  ).toEqual(['C']);
});

it('backs off definition reads and rearming while waiting for a rollup edit', async () => {
  const f = fixture('');
  await f.watch();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  const count = f.current.client.prepare('SELECT total_changes()').pluck();
  const changes = () => count.get() as number;
  const beforeEdit = changes();
  const parse = vi.spyOn(monitorParser, 'parseMonitorFile');
  const nextPull = f.send({ observations: [] });
  try {
    f.edit(ROLLUP);
    await new Promise<void>((resolve) => setTimeout(resolve, 1000));
    // The first read and the retries at 250 ms and 750 ms fit in this window.
    expect(changes() - beforeEdit).toBeLessThanOrEqual(8);
    expect(parse).toHaveBeenCalled();
    expect(parse.mock.calls.length).toBeLessThanOrEqual(3);
    expect(f.pullPending).toBe(false);
  } finally {
    parse.mockRestore();
  }

  expect((await f.tick()).erroredObservations).toEqual([]);
  await nextPull;
  await f.sendC();
  expect(f.rows()).toEqual([]);
  expect(f.state().notifyState.pendingRollup?.observations).toMatchObject([
    { observation: { title: 'C' } },
  ]);
});

it('resumes an established pull watcher after a cadence edit is reverted without a tick', async () => {
  const f = fixture('');
  await f.watch();
  const file = path.join(f.root, 'monitors', 'held', 'MONITOR.md');
  const original = readFileSync(file, 'utf8');
  const nextPull = f.send({ observations: [] });
  writeFileSync(file, original.replace('interval: 0s', 'interval: 1s'));
  await turns();
  expect(f.gated()).toBe(true);
  expect(f.pullPending).toBe(false);
  expect(vi.getTimerCount()).toBe(0);

  writeFileSync(file, original);
  vi.useRealTimers();
  await vi.waitFor(() => expect(f.pullPending).toBe(true), { timeout: 1000 });
  await nextPull;
  await f.sendC();
  expect(f.rows()).toEqual(['C']);
});

it('stops a pull watcher waiting for a notify edit without reconciliation', async () => {
  const f = fixture('');
  const handle = await f.watch();
  const nextPull = f.send({ observations: [] });
  f.edit(ROLLUP);
  await turns();
  expect(f.gated()).toBe(true);

  await handle.stop();
  await nextPull;
  expect(f.gated()).toBe(false);
  expect(f.pullPending).toBe(false);
});

it('mutating an admission snapshot cannot extend the next watch batch’s debounce', async () => {
  const f = fixture();
  await f.tick();
  await f.watch();
  const slot = sourceAdmissionFor(f.current.runtime)
    .snapshot()
    .find(
      ({ scope }) =>
        scope.workspacePath === f.root && scope.monitorId === 'held',
    );
  const notify = slot?.policy?.frontmatter.notify;
  if (notify?.strategy !== 'debounce') {
    throw new Error('Expected an admitted debounce policy.');
  }
  notify['settle-for'] = '1h';

  await f.sendC();
  const pending = f.state().notifyState.pendingDebounce;
  expect(f.rows()).toEqual([]);
  expect(
    pending?.observations.map(({ observation }) => observation.title),
  ).toEqual(['A', 'C']);
  expect(pending?.dueAt).toBe(new Date(START.getTime() + 10_000).toISOString());
});

for (const operation of ['baseline', 'observation'] as const) {
  for (const timing of ['before batch', 'after gate check'] as const) {
    it(`${operation} batch stays fenced by a failed edit closing ${timing}`, async () => {
      const f = fixture();
      await f.tick();
      await f.watch();
      const original = f.state();
      // A stale batch must not enter ordinary overdue flushing while its edit is blocked.
      if (operation === 'observation')
        vi.setSystemTime(new Date(START.getTime() + 11_000));
      f.edit('');
      f.fault();
      const send = () =>
        operation === 'baseline' ? f.sendBaseline() : f.sendC();
      let pending: Promise<void>;
      if (timing === 'after gate check') {
        const pause = f.pauseWatchAtGate();
        pending = send();
        try {
          await pause.ready;
          expect((await f.tick()).erroredObservations).toHaveLength(1);
        } finally {
          pause.resume();
        }
      } else {
        expect((await f.tick()).erroredObservations).toHaveLength(1);
        pending = send();
      }
      await turns();
      expect(f.gated()).toBe(true);
      expect(f.state()).toEqual(original);
      expect(f.rows()).toEqual([]);
      expect(f.hook().unread.total).toBe(0);
      f.recover();
      expect((await f.tick()).erroredObservations).toEqual([]);
      await pending;
      await turns();
      expect(f.rows()).toEqual(
        operation === 'observation' ? ['A', 'C'] : ['A'],
      );
      expect(f.state().sourceState).toEqual({
        cursor: operation === 'baseline' ? 999 : 1,
      });
      expect(
        f.current.store.latestSnapshot('held', 'obj', f.root)?.content,
      ).toBe(operation === 'observation' ? 'C' : 'A');
      expect(f.state().notifyState.policyKey).toEqual(expect.any(String));
    });
  }
}

it('cancellation drops a baseline-only batch caught by the failed-drain gate without persisting it', async () => {
  const f = fixture();
  await f.tick();
  const handle = await f.watch();
  const original = f.state();
  f.fault();
  f.edit('');
  const pause = f.pauseWatchAtGate();
  const pending = f.sendBaseline();
  try {
    await pause.ready;
    expect((await f.tick()).erroredObservations).toHaveLength(1);
  } finally {
    pause.resume();
  }
  await turns();
  expect(f.gated()).toBe(true);
  await handle.stop();
  await pending;
  expect(f.state()).toEqual(original);
  expect(f.rows()).toEqual([]);
});

for (const complete of [false, true]) {
  it(`startup drain refreshes the actual lead hook without tick/batch, completes=${complete}`, async () => {
    const f = fixture();
    await f.tick();
    const foreignBefore = readFileSync(f.foreign.hookStatePath, 'utf8');
    expect(f.hook().unread.total).toBe(0);
    f.edit('');
    f.reopen();
    await f.watch(complete);
    expect(f.rows()).toEqual(['A']);
    expect(f.hook()).toMatchObject({
      unread: { normal: 1, total: 1 },
      hasPendingNormal: true,
    });
    expect(readFileSync(f.foreign.hookStatePath, 'utf8')).toBe(foreignBefore);
    expect(f.current.store.listEvents({ sessionId: f.foreign.id })).toEqual([]);
    expect(f.calls).toBe(1);
  });
}

it('a failed startup drain leaves the hook unchanged until committed retry without a tick', async () => {
  const f = fixture();
  await f.tick();
  f.edit('');
  f.reopen();
  f.fault();
  const before = readFileSync(f.lead.hookStatePath, 'utf8');
  const blocked = await f.current.runtime.watchMonitors(
    path.join(f.root, 'monitors'),
    f.root,
  );
  handles.push(blocked);
  await turns();
  expect(f.rows()).toEqual([]);
  expect(readFileSync(f.lead.hookStatePath, 'utf8')).toBe(before);
  f.recover();
  await f.watch();
  expect(f.rows()).toEqual(['A']);
  expect(f.hook().hasPendingNormal).toBe(true);
});

it('an admitted watcher span finishes its synchronous writes before Interpret can close the gate', async () => {
  const f = fixture(DEBOUNCE + 'payload:\n  form: prose\n');
  f.queue.push({ title: 'B', snapshotText: 'B', objectKey: 'obj' });
  await f.tick();
  expect(f.state().notifyState.pendingDebounce?.observations).toHaveLength(2);
  const interpreted: unknown[][] = [];
  let blocked: ReturnType<typeof f.tick> | undefined;
  const registry = new SourceRegistry();
  registry.register(f.source);
  f.current.runtime = new AgentMonitorRuntime(
    f.current.store,
    registry,
    [claudeCodeAdapter],
    {
      async interpret() {
        // Interpret is async external work. It must see the accepted span committed,
        // and a reentrant failed edit cannot strand a materialization continuation.
        interpreted.push(f.rows());
        expect(f.current.client.inTransaction).toBe(false);
        if (!blocked) {
          f.current.client.exec(
            "CREATE TRIGGER reject_c BEFORE INSERT ON monitor_events WHEN NEW.summary = 'C' BEGIN SELECT RAISE(FAIL, 'reentrant edit fault'); END",
          );
          f.edit('');
          blocked = f.tick();
        }
        return { decision: 'deliver', digest: 'accepted' };
      },
    },
  );
  await f.watch();
  vi.setSystemTime(new Date(START.getTime() + 11_000));
  const nextPull = f.sendC();
  await turns();
  expect((await blocked)?.erroredObservations).toEqual([
    {
      monitorId: 'held',
      message:
        'Notify edit blocked; accepted holds retained: reentrant edit fault',
    },
  ]);
  await turns();
  expect(interpreted).toEqual([
    ['A', 'B'],
    ['A', 'B'],
  ]);
  expect(f.rows()).toEqual(['A', 'B']);
  expect(
    f
      .state()
      .notifyState.pendingDebounce?.observations.map(
        (item) => item.observation.title,
      ),
  ).toEqual(['C']);
  expect(f.state().sourceState).toEqual({ cursor: 1 });
  expect(f.pullPending).toBe(false);

  // The committed span is visible while the next pull waits for recovery.
  f.current.client.exec('DROP TRIGGER reject_c');
  expect((await f.tick()).erroredObservations).toEqual([]);
  await nextPull;
  expect(f.pullPending).toBe(true);
  expect(f.rows()).toEqual(['A', 'B', 'C']);
});

it('a queued batch adopts the latest successful pacing edit while keeping its execution/handling snapshot', async () => {
  const f = fixture();
  await f.tick();
  const watcher = await f.watch();
  f.edit(ROLLUP, 'normal', 'Edited instructions');
  const pause = f.pauseWatchAtGate();
  const admitted = f.sendC();
  try {
    await pause.ready;
    expect((await f.tick()).erroredObservations).toEqual([]);
  } finally {
    pause.resume();
  }
  await admitted;
  await turns();
  expect(f.rows()).toEqual(['A']);
  const captured = f.state().notifyState.pendingRollup?.observations;
  expect(captured).toHaveLength(1);
  expect(captured?.[0]).toMatchObject({
    monitor: { instructions: 'Captured instructions' },
    observation: { title: 'C' },
  });
  await watcher.stop();
  f.edit('');
  f.reopen();
  await f.watch();
  expect(f.rows()).toEqual(['A', 'C']);
  expect(
    f.current.store
      .listEvents({ sessionId: f.lead.id })
      .find((e) => e.summary === 'C')?.body,
  ).toBe('Captured instructions');
});

for (const kind of ['held', 'throttle'] as const) {
  it(`unchanged ${kind} policy preserves prior private-key clocks after restart/body edit`, async () => {
    const throttle = 'notify:\n  strategy: throttle\n  suppress-for: 1h\n';
    const f = fixture(
      kind === 'held' ? '' : throttle,
      kind === 'held' ? 'low..high' : 'normal',
    );
    if (kind === 'held')
      f.queue[0] = {
        title: 'A',
        salience: 'high',
        snapshotText: 'A',
        objectKey: 'obj',
      };
    await f.tick();
    const original = f.state();
    const key = notifyPolicyKey(
      f.edit(
        kind === 'held' ? '' : throttle,
        kind === 'held' ? 'low..high' : 'normal',
        'New body',
      ),
    );
    // Prior versions omitted escalation on immediate/throttle entries. Captured
    // held definitions remain the source of truth across this private encoding repair.
    const entries: unknown = JSON.parse(key);
    if (!Array.isArray(entries)) throw new Error('Invalid test policy key');
    const legacy = entries.map((entry: unknown) => {
      if (!Array.isArray(entry)) throw new Error('Invalid test policy entry');
      return entry[0] === 'immediate'
        ? entry.slice(0, 1)
        : entry[0] === 'throttle'
          ? entry.slice(0, 2)
          : entry;
    });
    const legacyState = {
      ...original,
      notifyState: {
        ...original.notifyState,
        policyKey: JSON.stringify(legacy),
      },
    };
    f.current.store.setMonitorState('held', f.root, legacyState);
    f.reopen();
    await f.tick();
    expect(f.state()).toEqual(legacyState);
    expect(f.rows()).toEqual(kind === 'held' ? [] : ['A']);
    expect(f.calls).toBe(1);
  });
}
