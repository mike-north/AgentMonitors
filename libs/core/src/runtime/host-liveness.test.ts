/**
 * Session liveness by host process: suspension, resume, expiry (002 §6.3,
 * 007 §4.4, Refs #396).
 *
 * Process liveness and the clock are injected: a fake process table stands in
 * for the host's pid and start identity, and fake timers drive `Date` for the
 * tick. The verified-surface list is injected too, because the code-level list
 * is empty and the environment switch never authorizes retirement.
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import type {
  ObservationContext,
  ObservationResult,
  ObservationSource,
} from '../observation/types.js';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { VERIFIED_CLAUDE_HOST_SURFACES } from '../adapter/claude-host-process.js';
import type {
  HostAncestryLookup,
  HostAncestryReader,
} from '../process/host-process.js';
import { RuntimeStore } from './store.js';
import {
  AgentMonitorRuntime,
  DEFAULT_SUSPENSION_RETENTION_MS,
} from './service.js';

const SURFACE = 'claude-code-cli';
const DAY_MS = 24 * 60 * 60 * 1000;
const START = new Date('2026-12-01T09:00:00Z');

/** A fake process table: pid → start identity. A missing pid is gone. */
class FakeProcesses {
  private readonly table = new Map<number, string>();
  unreadable = false;
  spawn(pid: number, startTime: string): void {
    this.table.set(pid, startTime);
  }
  exit(pid: number): void {
    this.table.delete(pid);
  }
  readonly read: HostAncestryReader = (pid) => {
    if (this.unreadable) {
      return Promise.resolve<HostAncestryLookup>({
        status: 'unreadable',
        reason: 'no process evidence on this platform',
      });
    }
    const startTime = this.table.get(pid);
    return Promise.resolve<HostAncestryLookup>(
      startTime === undefined
        ? { status: 'absent' }
        : {
            status: 'found',
            entry: { pid, ppid: 1, startTime, command: 'claude' },
          },
    );
  };
}

/** A source that reports each new `version` once; it counts its observations. */
function versionedSource(state: { version: number; calls: number }) {
  const source: ObservationSource = {
    name: 'versioned',
    scopeSchema: { type: 'object' },
    observe(
      _scope: Record<string, unknown>,
      context: ObservationContext,
    ): Promise<ObservationResult> {
      state.calls += 1;
      const seen = (context.previousState as { version?: number } | undefined)
        ?.version;
      return Promise.resolve({
        observations:
          seen === state.version
            ? []
            : [
                {
                  title: `version ${String(state.version)}`,
                  summary: `version ${String(state.version)}`,
                  snapshotText: `v${String(state.version)}`,
                  objectKey: 'thing',
                },
              ],
        nextState: { version: state.version },
      });
    },
  };
  return source;
}

interface World {
  readonly root: string;
  readonly dir: string;
  readonly dbPath: string;
  readonly processes: FakeProcesses;
  readonly state: { version: number; calls: number };
  open(options?: {
    verifiedSurfaces?: ReadonlySet<string>;
    suspensionRetentionMs?: number;
  }): { runtime: AgentMonitorRuntime; store: RuntimeStore; close(): void };
}

const roots: string[] = [];
const closers: (() => void)[] = [];

function world(): World {
  const root = mkdtempSync(path.join(tmpdir(), 'am-host-liveness-'));
  roots.push(root);
  const dir = path.join(root, 'monitors');
  mkdirSync(dir);
  const dbPath = path.join(root, 'state.sqlite');
  const processes = new FakeProcesses();
  const state = { version: 1, calls: 0 };
  return {
    root,
    dir,
    dbPath,
    processes,
    state,
    open(options = {}) {
      const db = createDb(dbPath);
      const store = new RuntimeStore(db);
      const registry = new SourceRegistry();
      registry.register(versionedSource(state));
      const runtime = new AgentMonitorRuntime(
        store,
        registry,
        [claudeCodeAdapter],
        undefined,
        {
          hostLiveness: {
            verifiedSurfaces: options.verifiedSurfaces ?? new Set([SURFACE]),
            readProcess: processes.read,
            ...(options.suspensionRetentionMs !== undefined
              ? { suspensionRetentionMs: options.suspensionRetentionMs }
              : {}),
          },
        },
      );
      const close = () => {
        if (db.$client.open) db.$client.close();
      };
      closers.push(close);
      return { runtime, store, close };
    },
  };
}

function openLead(
  runtime: AgentMonitorRuntime,
  w: World,
  hostProcess?: { pid: number; startTime: string; surface?: string },
  hostSessionId = 'host-1',
) {
  return runtime.openSession({
    ...claudeCodeAdapter.createSessionInput({
      hostSessionId,
      workspacePath: w.root,
    }),
    ...(hostProcess
      ? {
          hostProcess: {
            kind: 'identified' as const,
            pid: hostProcess.pid,
            startTime: hostProcess.startTime,
            surface: hostProcess.surface ?? SURFACE,
          },
        }
      : {}),
  });
}

function advance(ms: number): void {
  vi.setSystemTime(new Date(Date.now() + ms));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
  while (closers.length > 0) closers.pop()?.();
  while (roots.length > 0) {
    const dir = roots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('a live host keeps its watches (the #396 dormancy bug)', () => {
  it('delivers to a watch after far more than 30 minutes without a hook or claim', async () => {
    const w = world();
    w.processes.spawn(100, 'start-100');
    const { runtime, store } = w.open();
    const session = openLead(runtime, w, { pid: 100, startTime: 'start-100' });
    const watch = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'versioned',
      scope: {},
    });
    await runtime.tick(w.dir, w.root);
    expect(runtime.listEvents({ sessionId: session.id })).toHaveLength(1);

    // A long blocking wait: no hook, claim or declaration for six hours.
    advance(6 * 60 * 60 * 1000);
    w.state.version = 2;
    const result = await runtime.tick(w.dir, w.root);

    expect(store.getSessionById(session.id).status).toBe('active');
    expect(store.getEphemeralMonitorById(watch.id).status).toBe('active');
    expect(result.emittedEventIds).toHaveLength(1);
    expect(runtime.listEvents({ sessionId: session.id })).toHaveLength(2);
  });
});

describe('host loss suspends instead of reaping', () => {
  it('suspends a verified session whose host exited, pauses its watch and keeps its state', async () => {
    const w = world();
    w.processes.spawn(100, 'start-100');
    const { runtime, store } = w.open();
    const session = openLead(runtime, w, { pid: 100, startTime: 'start-100' });
    const watch = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'versioned',
      scope: {},
    });
    await runtime.tick(w.dir, w.root);
    const stateBefore = store.getMonitorState(watch.id, w.root);
    const eventsBefore = runtime.listEvents({ sessionId: session.id });
    expect(eventsBefore).toHaveLength(1);

    w.processes.exit(100);
    advance(60_000);
    const callsBefore = w.state.calls;
    w.state.version = 2;
    await runtime.tick(w.dir, w.root);

    const suspended = store.getSessionById(session.id);
    expect(suspended.status).toBe('suspended');
    expect(suspended.suspendedAt).toEqual(new Date(Date.now()));
    expect(suspended.suspensionExpiresAt).toEqual(
      new Date(Date.now() + DEFAULT_SUSPENSION_RETENTION_MS),
    );
    // Paused, not reaped: the declaration is intact and still listed.
    expect(store.getEphemeralMonitorById(watch.id).status).toBe('active');
    expect(runtime.listEphemeralMonitors(session.id)).toHaveLength(1);
    // Nothing observed while suspended; durable state is untouched.
    advance(60_000);
    await runtime.tick(w.dir, w.root);
    expect(w.state.calls).toBe(callsBefore);
    expect(store.getMonitorState(watch.id, w.root)).toEqual(stateBefore);
    expect(runtime.listEvents({ sessionId: session.id })).toEqual(eventsBefore);
  });

  it('defaults the advertised suspension to seven days', () => {
    expect(DEFAULT_SUSPENSION_RETENTION_MS).toBe(7 * DAY_MS);
  });

  it('counts a reused pid with a different start identity as gone', async () => {
    const w = world();
    w.processes.spawn(100, 'start-100');
    const { runtime, store } = w.open();
    const session = openLead(runtime, w, { pid: 100, startTime: 'start-100' });
    w.processes.exit(100);
    w.processes.spawn(100, 'a-different-process');
    await runtime.tick(w.dir, w.root);
    expect(store.getSessionById(session.id).status).toBe('suspended');
  });

  it('does not suspend while the same process is alive', async () => {
    const w = world();
    w.processes.spawn(100, 'start-100');
    const { runtime, store } = w.open();
    const session = openLead(runtime, w, { pid: 100, startTime: 'start-100' });
    await runtime.tick(w.dir, w.root);
    expect(store.getSessionById(session.id).status).toBe('active');
  });

  it('survives a daemon restart while suspended', async () => {
    const w = world();
    w.processes.spawn(100, 'start-100');
    let current = w.open();
    const session = openLead(current.runtime, w, {
      pid: 100,
      startTime: 'start-100',
    });
    current.runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'versioned',
      scope: {},
    });
    await current.runtime.tick(w.dir, w.root);
    w.processes.exit(100);
    await current.runtime.tick(w.dir, w.root);
    expect(current.store.getSessionById(session.id).status).toBe('suspended');
    current.close();

    advance(DAY_MS);
    current = w.open();
    await current.runtime.tick(w.dir, w.root);
    expect(current.store.getSessionById(session.id).status).toBe('suspended');
    expect(current.runtime.listEphemeralMonitors(session.id)).toHaveLength(1);
  });
});

describe('resume re-arms suspended watches', () => {
  it('observes and delivers a change made while suspended, across a restart', async () => {
    const w = world();
    w.processes.spawn(100, 'start-100');
    let current = w.open();
    const session = openLead(current.runtime, w, {
      pid: 100,
      startTime: 'start-100',
    });
    const watch = current.runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'versioned',
      scope: {},
    });
    await current.runtime.tick(w.dir, w.root);
    w.processes.exit(100);
    await current.runtime.tick(w.dir, w.root);
    expect(current.store.getSessionById(session.id).status).toBe('suspended');

    // The change happens while the host is gone, and the daemon restarts.
    w.state.version = 2;
    advance(2 * DAY_MS);
    current.close();
    current = w.open();
    await current.runtime.tick(w.dir, w.root);
    expect(current.runtime.listEvents({ sessionId: session.id })).toHaveLength(
      1,
    );

    // A resume of the same host session records the new host process.
    w.processes.spawn(200, 'start-200');
    const resumed = openLead(current.runtime, w, {
      pid: 200,
      startTime: 'start-200',
    });
    expect(resumed.id).toBe(session.id);
    expect(resumed.status).toBe('active');
    expect(resumed.suspendedAt).toBeUndefined();
    expect(resumed.suspensionExpiresAt).toBeUndefined();
    expect(current.store.getEphemeralMonitorById(watch.id).status).toBe(
      'active',
    );

    await current.runtime.tick(w.dir, w.root);
    const events = current.runtime.listEvents({ sessionId: session.id });
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.title)).toContain('version 2');
  });

  it('suspends again when the resumed host is itself lost', async () => {
    const w = world();
    w.processes.spawn(100, 'start-100');
    const { runtime, store } = w.open();
    const session = openLead(runtime, w, { pid: 100, startTime: 'start-100' });
    w.processes.exit(100);
    await runtime.tick(w.dir, w.root);
    w.processes.spawn(200, 'start-200');
    openLead(runtime, w, { pid: 200, startTime: 'start-200' });
    await runtime.tick(w.dir, w.root);
    expect(store.getSessionById(session.id).status).toBe('active');
    w.processes.exit(200);
    await runtime.tick(w.dir, w.root);
    expect(store.getSessionById(session.id).status).toBe('suspended');
  });
});

describe('suspension expiry and explicit end', () => {
  it('retires a suspension only after its advertised time, reaping its watches', async () => {
    const w = world();
    w.processes.spawn(100, 'start-100');
    const { runtime, store } = w.open({ suspensionRetentionMs: 3 * DAY_MS });
    const session = openLead(runtime, w, { pid: 100, startTime: 'start-100' });
    const watch = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'versioned',
      scope: {},
    });
    await runtime.tick(w.dir, w.root);
    w.processes.exit(100);
    await runtime.tick(w.dir, w.root);
    const { suspensionExpiresAt } = store.getSessionById(session.id);
    expect(suspensionExpiresAt).toEqual(new Date(Date.now() + 3 * DAY_MS));

    advance(3 * DAY_MS - 1_000);
    await runtime.tick(w.dir, w.root);
    expect(store.getSessionById(session.id).status).toBe('suspended');
    expect(store.getEphemeralMonitorById(watch.id).status).toBe('active');

    advance(2_000);
    await runtime.tick(w.dir, w.root);
    const retired = store.getSessionById(session.id);
    expect(retired.status).toBe('dormant');
    expect(retired.suspensionExpiresAt).toBeUndefined();
    expect(store.getEphemeralMonitorById(watch.id).status).toBe('reaped');
  });

  it('reaps a suspended session at an explicit end', async () => {
    const w = world();
    w.processes.spawn(100, 'start-100');
    const { runtime, store } = w.open();
    const session = openLead(runtime, w, { pid: 100, startTime: 'start-100' });
    const watch = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'versioned',
      scope: {},
    });
    w.processes.exit(100);
    await runtime.tick(w.dir, w.root);
    expect(store.getSessionById(session.id).status).toBe('suspended');
    runtime.closeSession(session.id);
    expect(store.getSessionById(session.id).status).toBe('dormant');
    expect(store.getEphemeralMonitorById(watch.id).status).toBe('reaped');
  });
});

describe('suspension and the ended/dormant ordering of 002 §6.1', () => {
  it('keeps a suspended session suspended on activity, and clears the suspension on an explicit end', async () => {
    const w = world();
    const { runtime, store } = w.open();
    const session = openLead(runtime, w, { pid: 100, startTime: 'start-100' });
    await runtime.tick(w.dir, w.root);
    expect(store.getSessionById(session.id).status).toBe('suspended');

    store.touchSession(session.id);
    expect(store.getSessionById(session.id)).toMatchObject({
      status: 'suspended',
      suspensionExpiresAt: new Date(
        START.getTime() + DEFAULT_SUSPENSION_RETENTION_MS,
      ),
    });

    const ended = runtime.closeSession(session.id);
    expect(ended.status).toBe('dormant');
    expect(ended.suspendedAt).toBeUndefined();
    expect(ended.suspensionExpiresAt).toBeUndefined();
  });

  it('records no end when a suspension expires, so activity can resume the session', async () => {
    const w = world();
    const { runtime, store } = w.open();
    const session = openLead(runtime, w, { pid: 100, startTime: 'start-100' });
    await runtime.tick(w.dir, w.root);
    advance(DEFAULT_SUSPENSION_RETENTION_MS);
    await runtime.tick(w.dir, w.root);

    const retired = store.getSessionById(session.id);
    expect(retired.status).toBe('dormant');
    expect(retired.endedAt).toBeUndefined();
    store.touchSession(session.id);
    expect(store.getSessionById(session.id).status).toBe('active');
  });
});

describe('unverifiable liveness keeps the inactivity bound and is never suspended', () => {
  const longAfter = 90 * DAY_MS;
  const MINUTE_MS = 60 * 1000;

  async function expectDormantOnlyAfterInactivity(
    w: World,
    sessionId: string,
    { runtime, store }: ReturnType<World['open']>,
  ) {
    advance(29 * MINUTE_MS);
    await runtime.tick(w.dir, w.root);
    expect(store.getSessionById(sessionId).status).toBe('active');
    expect(runtime.listEphemeralMonitors(sessionId)).toHaveLength(1);

    advance(2 * MINUTE_MS);
    await runtime.tick(w.dir, w.root);
    const retired = store.getSessionById(sessionId);
    expect(retired.status).toBe('dormant');
    expect(retired.suspendedAt).toBeUndefined();
    expect(retired.endedAt).toBeUndefined();
    expect(runtime.listEphemeralMonitors(sessionId)).toHaveLength(0);
  }

  it('a headless session with no host evidence', async () => {
    const w = world();
    const handle = w.open();
    const { runtime } = handle;
    const session = openLead(runtime, w);
    runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'versioned',
      scope: {},
    });
    await expectDormantOnlyAfterInactivity(w, session.id, handle);
  });

  it('a hook that recorded unknown', async () => {
    const w = world();
    const handle = w.open();
    const { runtime } = handle;
    const session = runtime.openSession({
      ...claudeCodeAdapter.createSessionInput({
        hostSessionId: 'host-1',
        workspacePath: w.root,
      }),
      hostProcess: { kind: 'unknown', reason: 'ambiguous ancestry' },
    });
    runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'versioned',
      scope: {},
    });
    await expectDormantOnlyAfterInactivity(w, session.id, handle);
  });

  it('identified evidence from a surface that is not on the trusted list, however it was recorded', async () => {
    const w = world();
    // The process is gone, but the daemon's own list verifies no surface; this
    // is the state an environment-switched trace leaves behind.
    const handle = w.open({ verifiedSurfaces: new Set() });
    const { runtime } = handle;
    const session = openLead(runtime, w, { pid: 100, startTime: 'start-100' });
    runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'versioned',
      scope: {},
    });
    await expectDormantOnlyAfterInactivity(w, session.id, handle);
  });

  it('the code-level verified list is empty, and the environment switch does not reach the daemon', async () => {
    expect([...VERIFIED_CLAUDE_HOST_SURFACES]).toEqual([]);
    vi.stubEnv('AGENTMONITORS_INTERNAL_VERIFIED_HOST_SURFACES', SURFACE);
    try {
      const w = world();
      const db = createDb(w.dbPath);
      closers.push(() => {
        if (db.$client.open) db.$client.close();
      });
      const registry = new SourceRegistry();
      registry.register(versionedSource(w.state));
      const store = new RuntimeStore(db);
      // No `hostLiveness` option: the runtime uses its own defaults.
      const runtime = new AgentMonitorRuntime(store, registry, [
        claudeCodeAdapter,
      ]);
      const session = openLead(runtime, w, {
        pid: 2_147_483_000,
        startTime: 'never-existed',
      });
      await runtime.tick(w.dir, w.root);
      expect(store.getSessionById(session.id).status).toBe('active');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('an unreadable process table is not evidence that the host is gone', async () => {
    const w = world();
    w.processes.spawn(100, 'start-100');
    const { runtime, store } = w.open();
    const session = openLead(runtime, w, { pid: 100, startTime: 'start-100' });
    w.processes.unreadable = true;
    advance(longAfter);
    await runtime.tick(w.dir, w.root);
    expect(store.getSessionById(session.id).status).toBe('active');
  });
});
