/**
 * Issue #801 / 002 §2.1, §4.1: a forced tick (`daemon once --force`) observes
 * a monitor that is not yet due and releases its held debounce batch on the
 * same tick, while an unforced tick keeps today's cadence and settle timing.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import type { Observation } from '../observation/types.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

let workspace: string;
let monitors: string;

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), 'force-tick-'));
  monitors = path.join(workspace, 'monitors');
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

function define(id: string, frontmatter: string): void {
  const directory = path.join(monitors, id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'MONITOR.md'),
    `---\nwatch:\n  type: fixture\n${frontmatter}---\nReport changes.\n`,
  );
}

/** A source that returns whatever the test queued for its next call. */
function open() {
  const queue: Observation[][] = [];
  const registry = new SourceRegistry();
  const observe = vi.fn(async () => ({ observations: queue.shift() ?? [] }));
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    defaultPollMs: 10_000,
    observe,
  });
  const store = new RuntimeStore(createDb(path.join(workspace, 'runtime.db')));
  return {
    runtime: new AgentMonitorRuntime(store, registry),
    observe,
    store,
    queue,
  };
}

const change = (title: string): Observation => ({
  title,
  snapshotText: title,
  objectKey: title,
});

describe('forced tick (issue #801)', () => {
  it('observes a monitor that is not yet due and records the attempt', async () => {
    define('interval', '');
    const { runtime, observe } = open();
    await runtime.tick(monitors, workspace);
    expect(observe).toHaveBeenCalledOnce();

    vi.setSystemTime(Date.now() + 1_000);
    const unforced = await runtime.tick(monitors, workspace);
    expect(observe).toHaveBeenCalledOnce();
    expect(unforced.skippedMonitors).toMatchObject([{ monitorId: 'interval' }]);

    const forced = await runtime.tick(monitors, workspace, { force: true });
    expect(observe).toHaveBeenCalledTimes(2);
    expect(forced.evaluatedMonitors).toEqual(['interval']);
    expect(forced.skippedMonitors).toEqual([]);

    // The forced attempt re-anchors cadence: the next unforced tick inside a
    // full interval from it is still skipped.
    vi.setSystemTime(Date.now() + 9_000);
    await runtime.tick(monitors, workspace);
    expect(observe).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 1_000);
    await runtime.tick(monitors, workspace);
    expect(observe).toHaveBeenCalledTimes(3);
  });

  it('observes a cron monitor before its window opens', async () => {
    define('cron', "cadence:\n  cron: '0 0 1 1 *'\n");
    const { runtime, observe } = open();
    const unforced = await runtime.tick(monitors, workspace);
    expect(observe).not.toHaveBeenCalled();
    expect(unforced.skippedMonitors).toMatchObject([{ monitorId: 'cron' }]);

    await runtime.tick(monitors, workspace, { force: true });
    expect(observe).toHaveBeenCalledOnce();
  });

  it('holds a high-urgency change until settle without force', async () => {
    define('high', 'urgency: high\n');
    const { runtime, queue } = open();
    await runtime.tick(monitors, workspace);

    queue.push([change('edited')]);
    vi.setSystemTime(Date.now() + 10_000);
    const held = await runtime.tick(monitors, workspace);
    expect(held.evaluatedMonitors).toEqual(['high']);
    expect(held.emittedEventIds).toEqual([]);
  });

  it('releases the change it observes in the same forced tick', async () => {
    define('high', 'urgency: high\n');
    const { runtime, store, queue } = open();
    await runtime.tick(monitors, workspace);

    queue.push([change('edited')]);
    vi.setSystemTime(Date.now() + 1_000);
    const forced = await runtime.tick(monitors, workspace, { force: true });
    expect(forced.emittedEventIds).toHaveLength(1);
    expect(forced.erroredObservations).toEqual([]);
    expect(
      store.getMonitorState('high', workspace).notifyState.pendingDebounce,
    ).toBeUndefined();
  });

  it('releases a batch an earlier unforced tick left settling, in order', async () => {
    define('high', 'urgency: high\n');
    const { runtime, store, queue } = open();
    await runtime.tick(monitors, workspace);

    queue.push([change('first')]);
    vi.setSystemTime(Date.now() + 10_000);
    expect(
      (await runtime.tick(monitors, workspace)).emittedEventIds,
    ).toHaveLength(0);
    expect(
      store.getMonitorState('high', workspace).notifyState.pendingDebounce
        ?.observations,
    ).toHaveLength(1);

    queue.push([change('second')]);
    vi.setSystemTime(Date.now() + 1_000);
    const forced = await runtime.tick(monitors, workspace, { force: true });
    expect(forced.emittedEventIds).toHaveLength(2);
    const titles = forced.emittedEventIds.map(
      (id) => store.getEventById(id).title,
    );
    expect(titles).toEqual(['first', 'second']);
    expect(
      store.getMonitorState('high', workspace).notifyState.pendingDebounce,
    ).toBeUndefined();
  });

  it('leaves a rollup batch for its window', async () => {
    define('rollup', "notify:\n  strategy: rollup\n  window: '0 0 1 1 *'\n");
    const { runtime, store, queue } = open();
    await runtime.tick(monitors, workspace);

    queue.push([change('edited')]);
    const forced = await runtime.tick(monitors, workspace, { force: true });
    expect(forced.emittedEventIds).toEqual([]);
    expect(
      store.getMonitorState('rollup', workspace).notifyState.pendingRollup
        ?.observations,
    ).toHaveLength(1);
  });
});
