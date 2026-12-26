import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ObservationResult } from '../observation/types.js';
import { SourceRegistry } from '../observation/registry.js';
import { createDb } from '../storage/db.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

/**
 * Monitors are admitted independently (002 §2.1, issue #884): a source that
 * waits for its timeout delays neither its siblings nor held work.
 */

let workspace: string;
let monitors: string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-01T08:58:30.000Z'));
  workspace = mkdtempSync(path.join(tmpdir(), 'agentmon-independent-'));
  monitors = path.join(workspace, 'monitors');
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

function define(id: string, frontmatter = ''): void {
  const directory = path.join(monitors, id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'MONITOR.md'),
    `---\nwatch:\n  type: fixture\n  id: ${id}\n${frontmatter}---\nReport changes.\n`,
  );
}

const IMMEDIATE = 'notify:\n  strategy: throttle\n  suppress-for: 1s\n';

function changed(title: string): ObservationResult {
  return { observations: [{ title, summary: title, objectKey: title }] };
}

/** Each monitor answers at once, or waits when the test holds its next call. */
function open() {
  const calls: string[] = [];
  const held = new Map<string, Promise<ObservationResult>>();
  const registry = new SourceRegistry();
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    defaultPollMs: 10_000,
    observe: (config) => {
      const id = String(config['id']);
      calls.push(id);
      const pending = held.get(id);
      held.delete(id);
      return pending ?? Promise.resolve(changed(id));
    },
  });
  const store = new RuntimeStore(createDb(path.join(workspace, 'runtime.db')));
  const runtime = new AgentMonitorRuntime(store, registry);
  return {
    runtime,
    calls,
    hold: (id: string) => {
      const call = Promise.withResolvers<ObservationResult>();
      held.set(id, call.promise);
      return call;
    },
    tick: (force = false) => runtime.tick(monitors, workspace, { force }),
    titles: () => runtime.listEvents({}).map((event) => event.title),
  };
}

const at = (time: string) => {
  vi.setSystemTime(new Date(`2026-06-01T${time}Z`));
};

describe('independent monitor admission', () => {
  it('delivers a healthy monitor while an earlier one still waits', async () => {
    define('a-slow', IMMEDIATE);
    define('b-fast', IMMEDIATE);
    const { runtime, hold, tick, titles } = open();
    const session = runtime.openSession({
      adapter: 'claude-code',
      hostSessionId: 'lead',
      agentIdentity: 'lead',
      workspacePath: workspace,
      hookStatePath: path.join(workspace, 'hook-state.json'),
    });
    const refreshed = vi.spyOn(runtime, 'refreshHookState');
    const slow = hold('a-slow');

    const ticking = tick();
    await vi.waitFor(() => {
      expect(titles()).toEqual(['b-fast']);
      // The session sees the event now, not when the slow source returns.
      expect(refreshed).toHaveBeenCalledWith(session.id);
    });

    slow.resolve(changed('a-slow'));
    const result = await ticking;
    // Results keep definition order, whichever source answered first.
    expect(result.evaluatedMonitors).toEqual(['a-slow', 'b-fast']);
    expect(result.emittedEventIds).toHaveLength(2);
  });

  it('runs a cron monitor every minute while two others wait for their timeout', async () => {
    define('a-hung');
    define('b-hung');
    define('c-cron', 'cadence:\n  cron: "* * * * *"\n  timezone: UTC\n');
    const { hold, tick, calls } = open();
    const hung = [hold('a-hung'), hold('b-hung')];

    const first = tick();
    await vi.waitFor(() => {
      expect(calls).toContain('c-cron');
    });
    for (const time of ['08:59:00', '08:59:30', '09:00:00']) {
      at(time);
      await tick();
    }

    // Three minutes, three cron runs, and no second call beside a hung one.
    expect(calls.filter((id) => id === 'c-cron')).toHaveLength(3);
    expect(calls.filter((id) => id.endsWith('-hung'))).toHaveLength(2);

    for (const call of hung) call.reject(new Error('timed out'));
    const result = await first;
    expect(result.erroredObservations).toEqual([
      { monitorId: 'a-hung', message: 'timed out' },
      { monitorId: 'b-hung', message: 'timed out' },
    ]);
  });

  it('evaluates at most eight monitors at a time and then the rest', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `m-${String(i)}`);
    for (const id of ids) define(id);
    const { hold, tick, calls } = open();
    const pending = ids.map((id) => hold(id));

    const ticking = tick();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(8);
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toEqual(ids.slice(0, 8));

    pending[3]?.resolve({ observations: [] });
    await vi.waitFor(() => {
      expect(calls).toEqual(ids.slice(0, 9));
    });
    for (const call of pending) call.resolve({ observations: [] });
    expect((await ticking).evaluatedMonitors).toEqual(ids);
  });

  it("opens a rollup window on time while the monitor's own source is slow", async () => {
    define(
      'digest',
      'notify:\n  strategy: rollup\n  window: "0 9 * * *"\n  timezone: UTC\n',
    );
    const { hold, tick, titles, calls } = open();
    await tick();
    expect(titles()).toEqual([]);

    at('08:59:30');
    const slow = hold('digest');
    const polling = tick();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    at('09:00:00');
    const window = await tick();
    expect(window.emittedEventIds).toHaveLength(1);
    expect(titles()).toEqual(['digest']);

    // The late result was not part of that window. It waits for the next one.
    at('09:00:45');
    slow.resolve(changed('late'));
    expect((await polling).emittedEventIds).toEqual([]);
    vi.setSystemTime(new Date('2026-06-02T09:00:00.000Z'));
    await tick();
    expect(titles().sort()).toEqual(['digest', 'digest', 'late']);
  });

  it('keeps the window for a poll that began in its minute', async () => {
    define(
      'digest',
      'cadence:\n  cron: "0 9 * * *"\n  timezone: UTC\nnotify:\n  strategy: rollup\n  window: "0 9 * * *"\n  timezone: UTC\n',
    );
    const { hold, tick, titles, calls } = open();
    at('09:00:05');
    const slow = hold('digest');
    const polling = tick();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    at('09:00:25');
    await tick();
    at('09:00:45');
    slow.resolve(changed('today'));
    expect((await polling).emittedEventIds).toHaveLength(1);
    expect(titles()).toEqual(['today']);
  });

  it('fires a minute once when a poll from an earlier minute returns after it', async () => {
    define(
      'digest',
      'notify:\n  strategy: rollup\n  window: "* * * * *"\n  timezone: UTC\n',
    );
    const { hold, tick, titles, calls } = open();
    at('08:59:50');
    const slow = hold('digest');
    const polling = tick();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    at('09:00:10');
    await tick();
    at('09:00:20');
    slow.resolve(changed('late'));
    await polling;
    expect(titles()).toEqual(['late']);

    // Minute 09:00 has fired, so this result waits for 09:01.
    at('09:00:30');
    await tick();
    expect(titles()).toEqual(['late']);
    at('09:01:00');
    await tick();
    expect(titles().sort()).toEqual(['digest', 'digest', 'late']);
  });

  it('settles held work on time during a slow poll, but a forced tick does not release it', async () => {
    define('batch', 'notify:\n  strategy: debounce\n  settle-for: 1m\n');
    const { hold, tick, titles, calls } = open();
    await tick();

    at('08:59:00');
    const slow = hold('batch');
    const polling = tick();
    await vi.waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    await tick(true);
    expect(titles()).toEqual([]);

    at('08:59:30');
    await tick();
    expect(titles()).toEqual(['batch']);

    slow.resolve({ observations: [] });
    await polling;
    expect(titles()).toEqual(['batch']);
  });
});
