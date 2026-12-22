/**
 * Accepted notify work across suspension, resume and expiry (002 §6.3–§6.4,
 * Refs #636). Suspension is reached through the real tick sweep, with an
 * injected process table and clock, and every step reopens the database.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { SourceRegistry } from '../observation/registry.js';
import type { MonitorDefinition } from '../schema/types.js';
import { createDb } from '../storage/db.js';
import {
  AgentMonitorRuntime,
  DEFAULT_SUSPENSION_RETENTION_MS,
} from './service.js';
import { RuntimeStore } from './store.js';
import type { EphemeralMonitorRecord } from './types.js';

const START = new Date('2026-12-01T09:00:00Z');
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SURFACE = 'claude-code-cli';

/** Debounce is what a high-urgency declaration gets; rollup is injected. */
type Strategy = 'debounce' | 'rollup';

const roots: string[] = [];
const closers: (() => void)[] = [];

function world(strategy: Strategy) {
  const root = mkdtempSync(path.join(tmpdir(), 'am-suspended-held-'));
  roots.push(root);
  const dir = path.join(root, 'monitors');
  mkdirSync(dir);
  const host = { alive: true };
  const source = { version: 1 };
  const registry = new SourceRegistry();
  registry.register({
    name: 'versioned',
    scopeSchema: { type: 'object' },
    observe(_scope, context) {
      const seen = (context.previousState as { version?: number } | undefined)
        ?.version;
      return Promise.resolve({
        observations:
          seen === source.version
            ? []
            : [{ title: `version ${String(source.version)}` }],
        nextState: { version: source.version },
      });
    },
  });

  /** A new daemon over the same database. */
  function boot() {
    while (closers.length > 0) closers.pop()?.();
    const db = createDb(path.join(root, 'state.sqlite'));
    closers.push(() => db.$client.close());
    const store = new RuntimeStore(db);
    const runtime = new AgentMonitorRuntime(
      store,
      registry,
      [claudeCodeAdapter],
      undefined,
      {
        hostLiveness: {
          verifiedSurfaces: new Set([SURFACE]),
          readProcess: (pid) =>
            Promise.resolve(
              pid === 100 && !host.alive
                ? { status: 'absent' as const }
                : {
                    status: 'found' as const,
                    entry: {
                      pid,
                      ppid: 1,
                      startTime: `start-${String(pid)}`,
                      command: 'claude',
                    },
                  },
            ),
        },
      },
    );
    if (strategy === 'rollup') {
      // Declarations expose urgency only, so no released path holds a rollup.
      const internals = runtime as unknown as {
        ephemeralRecordToMonitor(
          record: EphemeralMonitorRecord,
        ): MonitorDefinition;
      };
      const rebuild = internals.ephemeralRecordToMonitor.bind(runtime);
      vi.spyOn(internals, 'ephemeralRecordToMonitor').mockImplementation(
        (record) => {
          const monitor = rebuild(record);
          monitor.frontmatter.notify = {
            strategy: 'rollup',
            window: '0 12 * * *',
            timezone: 'UTC',
          };
          return monitor;
        },
      );
    }
    return { runtime, store };
  }

  const open = (
    runtime: AgentMonitorRuntime,
    hostSessionId: string,
    pid?: number,
  ) =>
    runtime.openSession({
      ...claudeCodeAdapter.createSessionInput({
        hostSessionId,
        workspacePath: root,
      }),
      ...(pid === undefined
        ? {}
        : {
            hostProcess: {
              kind: 'identified' as const,
              pid,
              startTime: `start-${String(pid)}`,
              surface: SURFACE,
            },
          }),
    });

  return { root, dir, host, source, boot, open };
}

/** An accepted, unreleased batch whose owner the sweep has then suspended. */
async function suspendedHold(strategy: Strategy) {
  const w = world(strategy);
  const first = w.boot();
  const session = w.open(first.runtime, 'owner', 100);
  const bystander = w.open(first.runtime, 'bystander');
  const watch = first.runtime.declareEphemeralMonitor({
    sessionId: session.id,
    source: 'versioned',
    scope: {},
    urgency: 'high',
  });
  await first.runtime.tick(w.dir, w.root);
  const accepted = first.store.getMonitorState(watch.id, w.root).notifyState;
  const batch =
    strategy === 'debounce' ? accepted.pendingDebounce : accepted.pendingRollup;
  expect(batch?.observations).toHaveLength(1);

  // The daemon restarts during the hold, and the host is gone by then.
  w.host.alive = false;
  const second = w.boot();
  await second.runtime.tick(w.dir, w.root);
  expect(second.store.getSessionById(session.id).status).toBe('suspended');
  expect(second.store.getMonitorState(watch.id, w.root).notifyState).toEqual(
    accepted,
  );
  return { w, session, bystander, watch, accepted, ...second };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (closers.length > 0) closers.pop()?.();
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe.each(['debounce', 'rollup'] as const)(
  'a suspended %s hold',
  (strategy) => {
    it('is released exactly once after a resume, with its original acceptance', async () => {
      const { w, session, bystander, watch, accepted } =
        await suspendedHold(strategy);
      vi.setSystemTime(new Date(START.getTime() + DAY_MS));
      w.source.version = 2; // a change made while suspended
      const { runtime, store } = w.boot();
      expect((await runtime.tick(w.dir, w.root)).emittedEventIds).toEqual([]);
      expect(store.getMonitorState(watch.id, w.root).notifyState).toEqual(
        accepted,
      );

      w.open(runtime, 'owner', 200);
      await runtime.tick(w.dir, w.root);
      const titles = () =>
        runtime
          .listEvents({ sessionId: session.id })
          .map((event) => event.title)
          .sort();
      // An overdue debounce batch leaves alone, ahead of the newer change. A
      // rollup batch has no deadline: it waits for its next window.
      expect(titles()).toEqual(strategy === 'debounce' ? ['version 1'] : []);

      // The debounce settle of the newer change, then the next rollup window.
      vi.setSystemTime(
        new Date(
          strategy === 'debounce'
            ? Date.now() + HOUR_MS
            : START.getTime() + DAY_MS + 3 * HOUR_MS,
        ),
      );
      await runtime.tick(w.dir, w.root);
      await w.boot().runtime.tick(w.dir, w.root);
      const reopened = w.boot().runtime;
      const events = reopened.listEvents({ sessionId: session.id });
      expect(events.map((event) => event.title).sort()).toEqual([
        'version 1',
        'version 2',
      ]);
      expect(
        events.find((event) => event.title === 'version 1')?.acquiredAt,
      ).toEqual(START);
      expect(reopened.listEvents({ sessionId: bystander.id })).toEqual([]);
    });

    it('is recorded as discarded when the suspension expires', async () => {
      const { w, session, watch } = await suspendedHold(strategy);
      vi.setSystemTime(
        new Date(START.getTime() + DEFAULT_SUSPENSION_RETENTION_MS + 1_000),
      );
      const { runtime } = w.boot();
      expect((await runtime.tick(w.dir, w.root)).emittedEventIds).toEqual([]);

      const reopened = w.boot();
      expect(reopened.store.getEphemeralMonitorById(watch.id).status).toBe(
        'reaped',
      );
      const input = {
        monitorsDir: w.dir,
        workspacePath: w.root,
        monitorId: watch.id,
      };
      const disposition = {
        monitorId: watch.id,
        disposition: 'discarded-on-retirement',
        observations: 1,
        recordedAt: new Date().toISOString(),
      };
      const doctor = await reopened.runtime.doctorReport(input);
      expect(doctor.heldNotifyWork).toEqual([]);
      expect(doctor.heldNotifyDispositions).toEqual([disposition]);
      expect(
        (await reopened.runtime.explainMonitor(input)).stages.find(
          (stage) => stage.id === 'notify',
        )?.details,
      ).toEqual(disposition);

      // A later resume revives the session, not the retired watch or its work.
      w.open(reopened.runtime, 'owner', 200);
      expect(
        (await reopened.runtime.tick(w.dir, w.root)).emittedEventIds,
      ).toEqual([]);
      expect(reopened.runtime.listEphemeralMonitors(session.id)).toEqual([]);
    });
  },
);

it('leaves released events unread when a later hold is discarded at expiry', async () => {
  const w = world('debounce');
  const { runtime, store } = w.boot();
  const session = w.open(runtime, 'owner', 100);
  const watch = runtime.declareEphemeralMonitor({
    sessionId: session.id,
    source: 'versioned',
    scope: {},
    urgency: 'high',
  });
  await runtime.tick(w.dir, w.root);
  vi.setSystemTime(new Date(START.getTime() + HOUR_MS));
  w.source.version = 2;
  await runtime.tick(w.dir, w.root); // releases version 1, holds version 2
  w.host.alive = false;
  await runtime.tick(w.dir, w.root);
  vi.setSystemTime(
    new Date(Date.now() + DEFAULT_SUSPENSION_RETENTION_MS + 1_000),
  );
  await runtime.tick(w.dir, w.root);

  expect(
    store.getMonitorState(watch.id, w.root).notifyState.disposition,
  ).toMatchObject({ observations: 1 });
  expect(
    runtime
      .listEvents({ sessionId: session.id, unreadOnly: true })
      .map((event) => event.title),
  ).toEqual(['version 1']);
});

it('keeps the watch and hold of a session resumed after the sweep listed it as expired', async () => {
  const { w, session, watch, runtime, store } = await suspendedHold('debounce');
  vi.setSystemTime(
    new Date(START.getTime() + DEFAULT_SUSPENSION_RETENTION_MS + 1_000),
  );
  const listed = store.expiredSuspendedSessions(w.root, new Date());
  expect(listed.map(({ id }) => id)).toEqual([session.id]);
  w.host.alive = true;
  w.open(runtime, 'owner', 200);
  vi.spyOn(store, 'expiredSuspendedSessions').mockReturnValueOnce(listed);

  const result = await runtime.tick(w.dir, w.root);

  expect(store.getSessionById(session.id).status).toBe('active');
  expect(store.getEphemeralMonitorById(watch.id).status).toBe('active');
  expect(result.emittedEventIds).toHaveLength(1);
});

it('keeps a session suspended again after the sweep listed its earlier expiry', async () => {
  const { w, session, watch, accepted, runtime, store } =
    await suspendedHold('debounce');
  vi.setSystemTime(
    new Date(START.getTime() + DEFAULT_SUSPENSION_RETENTION_MS + 1_000),
  );
  const listed = store.expiredSuspendedSessions(w.root, new Date());
  w.host.alive = true;
  w.open(runtime, 'owner', 200);
  const expiresAt = new Date(Date.now() + DEFAULT_SUSPENSION_RETENTION_MS);
  expect(
    store.suspendSession(
      session.id,
      { pid: 200, startTime: 'start-200' },
      new Date(),
      expiresAt,
    ),
  ).toBe(true);
  vi.spyOn(store, 'expiredSuspendedSessions').mockReturnValueOnce(listed);

  await runtime.tick(w.dir, w.root);

  expect(store.getSessionById(session.id).status).toBe('suspended');
  expect(store.getEphemeralMonitorById(watch.id).status).toBe('active');
  expect(store.getMonitorState(watch.id, w.root).notifyState).toEqual(accepted);
});

it('keeps the watch and hold of a session touched after the sweep listed it as inactive', async () => {
  const w = world('debounce');
  const { runtime, store } = w.boot();
  // No host evidence, so the inactivity bound applies (002 §6.2).
  const session = w.open(runtime, 'owner');
  const watch = runtime.declareEphemeralMonitor({
    sessionId: session.id,
    source: 'versioned',
    scope: {},
    urgency: 'high',
  });
  await runtime.tick(w.dir, w.root);
  vi.setSystemTime(new Date(START.getTime() + DAY_MS));
  const listed = store.staleActiveSessions(w.root, new Date());
  expect(listed.map(({ id }) => id)).toEqual([session.id]);
  store.touchSession(session.id);
  vi.spyOn(store, 'staleActiveSessions').mockReturnValueOnce(listed);

  const result = await runtime.tick(w.dir, w.root);

  expect(store.getSessionById(session.id).status).toBe('active');
  expect(store.getEphemeralMonitorById(watch.id).status).toBe('active');
  expect(result.emittedEventIds).toHaveLength(1);
});
