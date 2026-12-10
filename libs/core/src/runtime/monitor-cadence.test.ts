import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../inbox/db.js';
import { SourceRegistry } from '../observation/registry.js';
import type {
  ObservationContext,
  ObservationSource,
} from '../observation/types.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

let workspace: string;
let monitors: string;

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), 'monitor-cadence-'));
  monitors = path.join(workspace, 'monitors');
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-01T12:00:55Z'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

function define(id: string, scope = '', cadence = ''): string {
  const directory = path.join(monitors, id);
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'MONITOR.md');
  writeFileSync(
    file,
    `---\nwatch:\n  type: fixture\n${scope}${cadence}---\nReport changes.\n`,
  );
  return file;
}

function open(source: Partial<ObservationSource> = {}) {
  const registry = new SourceRegistry();
  const observe = vi.fn(
    async (_config: Record<string, unknown>, _context: ObservationContext) => ({
      observations: [],
    }),
  );
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    observe,
    ...source,
  });
  const store = new RuntimeStore(createDb(path.join(workspace, 'runtime.db')));
  return { runtime: new AgentMonitorRuntime(store, registry), observe, store };
}

const everyMinute = "cadence:\n  cron: '* * * * *'\n";
const noon = "cadence:\n  cron: '0 12 * * *'\n";

describe('durable monitor cadence', () => {
  it('does not reacquire a failed cron minute after reopening and preserves the checkpoint', async () => {
    define('cron', '', everyMinute);
    const observe = vi.fn(async () => {
      throw new Error('HTTP 503');
    });
    const { runtime, store } = open({ observe });
    store.setMonitorState('cron', workspace, { sourceState: { cursor: 7 } });
    expect(
      (await runtime.tick(monitors, workspace)).erroredObservations,
    ).toEqual([{ monitorId: 'cron', message: 'HTTP 503' }]);

    const restarted = open({ observe });
    vi.setSystemTime(new Date('2026-06-01T12:00:56Z'));
    expect(
      (await restarted.runtime.tick(monitors, workspace)).skippedMonitors,
    ).toEqual([{ monitorId: 'cron', waitingForCron: true }]);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(restarted.store.getMonitorState('cron', workspace)).toMatchObject({
      sourceState: { cursor: 7 },
    });

    vi.setSystemTime(new Date('2026-06-01T12:01:05Z'));
    await restarted.runtime.tick(monitors, workspace);
    vi.setSystemTime(new Date('2026-06-01T12:02:05Z'));
    await restarted.runtime.tick(monitors, workspace);
    expect(observe).toHaveBeenCalledTimes(3);
  });

  it('uses the clock at acquisition after an earlier monitor finishes', async () => {
    define('a-slow');
    define('z-noon', '  target: noon\n', noon);
    const { runtime } = open({
      observe: async (config) => {
        expect(config['target']).toBeUndefined();
        vi.setSystemTime(new Date('2026-06-01T12:01:10Z'));
        return { observations: [] };
      },
    });
    const tick = await runtime.tick(monitors, workspace);
    expect(tick.evaluatedMonitors).toEqual(['a-slow']);
    expect(tick.skippedMonitors).toEqual([
      { monitorId: 'z-noon', waitingForCron: true },
    ]);
  });

  it('preserves the full interval across second boundaries and a reopen', async () => {
    define('seconds', '  interval: 1s\n');
    vi.setSystemTime(new Date('2026-06-01T12:00:00.950Z'));
    await open().runtime.tick(monitors, workspace);
    const { runtime, observe } = open();
    vi.setSystemTime(new Date('2026-06-01T12:00:01.050Z'));
    expect((await runtime.tick(monitors, workspace)).skippedMonitors).toEqual([
      { monitorId: 'seconds', nextDueAt: new Date('2026-06-01T12:00:01.950Z') },
    ]);
    expect(observe).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-06-01T12:00:01.950Z'));
    await runtime.tick(monitors, workspace);
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it.each(['', noon])(
    'keeps plugin-owned cron and timezone with cadence %j',
    async (cadence) => {
      define('plugin', '  cron: 42\n  timezone: source-local\n', cadence);
      const { runtime, observe } = open({
        scopeSchema: {
          type: 'object',
          properties: {
            cron: { type: 'integer' },
            timezone: { type: 'string' },
          },
          required: ['cron', 'timezone'],
          additionalProperties: false,
        },
      });
      await runtime.tick(monitors, workspace);
      expect(observe).toHaveBeenCalledWith(
        { cron: 42, timezone: 'source-local' },
        expect.anything(),
      );
    },
  );

  it('agrees on waiting for cron in tick, doctor, and explain', async () => {
    define('noon', '', noon);
    vi.setSystemTime(new Date('2026-06-01T12:05:04Z'));
    const { runtime, observe } = open();
    expect((await runtime.tick(monitors, workspace)).skippedMonitors).toEqual([
      { monitorId: 'noon', waitingForCron: true },
    ]);
    const report = await runtime.doctorReport({
      monitorsDir: monitors,
      workspacePath: workspace,
    });
    expect(report.monitors[0]).toMatchObject({
      due: false,
      cadence: "cron '0 12 * * *' (UTC)",
    });
    expect(report.monitors[0]).not.toHaveProperty('nextDueAt');
    const explanation = await runtime.explainMonitor({
      monitorId: 'noon',
      monitorsDir: monitors,
      workspacePath: workspace,
    });
    expect(
      explanation.stages.find(({ id }) => id === 'scheduling')?.details,
    ).toEqual({ due: false });
    expect(observe).not.toHaveBeenCalled();
  });

  it.each(['UTC', 'Not/AZone'])(
    'keeps off-window and invalid watchers from reading (%s)',
    async (timezone) => {
      define('noon', '', `${noon}  timezone: ${timezone}\n`);
      vi.setSystemTime(new Date('2026-06-01T12:05:04Z'));
      const watch = vi.fn(() => ({
        async *[Symbol.asyncIterator]() {
          yield { observations: [] };
        },
      }));
      const { runtime, observe } = open({ watch });
      const handle = await runtime.watchMonitors(monitors, workspace);
      try {
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        await runtime.tick(monitors, workspace);
        expect(watch).not.toHaveBeenCalled();
        expect(observe).not.toHaveBeenCalled();
      } finally {
        await handle.stop();
      }
    },
  );

  it('paces iterator pulls and aborts a pending pull when the definition is removed', async () => {
    const file = define('watch', '  interval: 1s\n');
    const secondPull = Promise.withResolvers<undefined>();
    const pulled = vi.fn();
    const closed = vi.fn();
    const { runtime } = open({
      async *watch(_config, { signal }) {
        try {
          pulled();
          yield { observations: [], nextState: { cursor: 1 } };
          pulled();
          secondPull.resolve(undefined);
          await new Promise<void>((done) =>
            signal?.addEventListener('abort', () => done(), { once: true }),
          );
          if (signal?.aborted) return;
          pulled();
        } finally {
          closed();
        }
      },
    });
    const handle = await runtime.watchMonitors(monitors, workspace);
    try {
      await vi.advanceTimersByTimeAsync(999);
      expect(pulled).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await secondPull.promise;
      rmSync(file);
      await runtime.tick(monitors, workspace);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pulled).toHaveBeenCalledTimes(2);
      expect(closed).toHaveBeenCalledOnce();
    } finally {
      await handle.stop();
    }
  });
});
