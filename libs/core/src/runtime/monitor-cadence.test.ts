import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import type {
  ObservationContext,
  ObservationSource,
} from '../observation/types.js';
import { parseMonitorFile } from '../parser/parse-monitor.js';
import { scanMonitors } from '../parser/scan-monitors.js';
import { AgentMonitorRuntime, type MonitorFileAccess } from './service.js';
import { RuntimeStore } from './store.js';
import { storeWriter } from './store-writer.js';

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

function open(
  source: Partial<ObservationSource> = {},
  monitorFiles?: MonitorFileAccess,
) {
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
  return {
    runtime: new AgentMonitorRuntime(
      store,
      registry,
      [],
      undefined,
      monitorFiles && { monitorFiles },
    ),
    observe,
    store,
  };
}

function onArm(store: RuntimeStore, callback: () => void): void {
  const db = storeWriter(store);
  db.function('on_arm', () => {
    callback();
    return 0;
  });
  db.exec(`
    CREATE TEMP TRIGGER after_insert_arm AFTER INSERT ON monitor_acquisition
    WHEN NEW.dispatching > 0 BEGIN SELECT on_arm(); END;
    CREATE TEMP TRIGGER after_update_arm AFTER UPDATE ON monitor_acquisition
    WHEN NEW.dispatching > 0 BEGIN SELECT on_arm(); END;
  `);
}

const everyMinute = "cadence:\n  cron: '* * * * *'\n";
const noon = "cadence:\n  cron: '0 12 * * *'\n";

describe('doctor report under a slower poll loop', () => {
  const report = async (
    source: Partial<ObservationSource>,
    interval = '5s',
  ) => {
    define('fast', '', `cadence:\n  interval: ${interval}\n`);
    const { runtime } = open(source);
    await runtime.tick(monitors, workspace);
    const [rollup] = (
      await runtime.doctorReport({
        monitorsDir: monitors,
        workspacePath: workspace,
        pollMs: 30_000,
      })
    ).monitors;
    return rollup;
  };

  it('reports the poll interval as the effective cadence', async () => {
    expect(await report({})).toMatchObject({
      pollLimit: { intervalMs: 5_000, pollMs: 30_000, effectiveMs: 30_000 },
      due: false,
      nextDueAt: new Date('2026-06-01T12:01:25Z'),
    });
  });

  it('rounds an interval that is not a whole number of polls up', async () => {
    expect(await report({}, '45s')).toMatchObject({
      pollLimit: { intervalMs: 45_000, pollMs: 30_000, effectiveMs: 60_000 },
      due: false,
      nextDueAt: new Date('2026-06-01T12:01:55Z'),
    });
  });

  it('says nothing when the poll divides the interval', async () => {
    const rollup = await report({}, '60s');
    expect(rollup?.pollLimit).toBeUndefined();
    expect(rollup?.nextDueAt).toEqual(new Date('2026-06-01T12:01:55Z'));
  });

  it('leaves a watching source on its own cadence', async () => {
    const rollup = await report({
      watch: vi.fn(),
    });
    expect(rollup?.pollLimit).toBeUndefined();
    expect(rollup?.nextDueAt).toEqual(new Date('2026-06-01T12:01:00Z'));
  });
});

describe('durable monitor cadence', () => {
  it('dispatches the due poll when an unchanged rescan completes during its definition read', async () => {
    define('hourly', '', 'cadence:\n  interval: 1h\n');
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let reads = 0;
    const { runtime, observe } = open(
      {},
      {
        scan: (directory) => scanMonitors(directory),
        async parse(filePath) {
          const parsed = parseMonitorFile(filePath);
          if (++reads === 2) {
            entered.resolve(undefined);
            await release.promise;
          }
          return parsed;
        },
        stat: async () => 'other',
      },
    );

    const first = runtime.tick(monitors, workspace);
    try {
      await entered.promise;
      expect(
        (await runtime.tick(monitors, workspace)).evaluatedMonitors,
      ).toEqual([]);
    } finally {
      release.resolve(undefined);
      await first;
    }
    expect((await first).evaluatedMonitors).toEqual(['hourly']);
    expect(observe).toHaveBeenCalledOnce();
    expect((await runtime.tick(monitors, workspace)).skippedMonitors).toEqual([
      { monitorId: 'hourly', nextDueAt: new Date(Date.now() + 3_600_000) },
    ]);
  });

  it('leaves cadence due when the definition read refuses dispatch', async () => {
    define('hourly', '', 'cadence:\n  interval: 1h\n');
    let reads = 0;
    const { runtime, observe } = open(
      {},
      {
        scan: (directory) => scanMonitors(directory),
        async parse(filePath) {
          return ++reads === 2
            ? { ok: false, filePath, error: 'Filesystem lookup timed out' }
            : parseMonitorFile(filePath);
        },
        stat: async () => 'other',
      },
    );
    expect((await runtime.tick(monitors, workspace)).evaluatedMonitors).toEqual(
      [],
    );
    expect(observe).not.toHaveBeenCalled();
    expect((await runtime.tick(monitors, workspace)).evaluatedMonitors).toEqual(
      ['hourly'],
    );
    expect(observe).toHaveBeenCalledOnce();
  });

  it('refuses a source start when its definition changes during arming', async () => {
    const interval = 'cadence:\n  interval: 1h\n';
    define('edited', '  target: old\n', interval);
    const { runtime, store, observe } = open(
      {},
      {
        scan: scanMonitors,
        parse: async (file) => parseMonitorFile(file),
        stat: async () => 'other',
      },
    );
    let edited = false;
    onArm(store, () => {
      if (edited) return;
      edited = true;
      define('edited', '  target: new\n', interval);
    });

    expect((await runtime.tick(monitors, workspace)).evaluatedMonitors).toEqual(
      [],
    );
    expect(edited).toBe(true);
    expect(observe).not.toHaveBeenCalled();
    define('edited', '  target: old\n', interval);
    expect((await runtime.tick(monitors, workspace)).evaluatedMonitors).toEqual(
      ['edited'],
    );
    expect(observe).toHaveBeenCalledOnce();
  });

  it('starts a first pull watcher after a body edit is reverted without a tick', async () => {
    const file = define('edited');
    const original = readFileSync(file, 'utf8');
    const watch = vi.fn(async function* () {
      yield { observations: [] };
    });
    const { runtime, store } = open({ watchMode: 'pull', watch });
    let edited = false;
    onArm(store, () => {
      if (edited) return;
      edited = true;
      writeFileSync(
        file,
        original.replace('Report changes.', 'Temporary body.'),
      );
    });

    const handle = await runtime.watchMonitors(monitors, workspace);
    try {
      await turn();
      expect(edited).toBe(true);
      expect(watch).not.toHaveBeenCalled();
      writeFileSync(file, original);

      vi.useRealTimers();
      await vi.waitFor(() => expect(watch).toHaveBeenCalledOnce(), {
        timeout: 1000,
      });
    } finally {
      await handle.stop();
    }
  });

  it('keeps a pull watcher when arming crosses into the next cron minute', async () => {
    define('rollover', '', everyMinute);
    const pulled = vi.fn();
    const { runtime, store } = open(
      {
        watchMode: 'pull',
        async *watch(_config, { now }) {
          pulled(now);
          yield { observations: [] };
        },
      },
      {
        scan: scanMonitors,
        parse: async (file) => parseMonitorFile(file),
        stat: async () => 'other',
      },
    );
    let advanced = false;
    onArm(store, () => {
      if (advanced) return;
      advanced = true;
      vi.setSystemTime(new Date('2026-06-01T12:01:00Z'));
    });

    const handle = await runtime.watchMonitors(monitors, workspace);
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(advanced).toBe(true);
      expect(pulled).toHaveBeenCalledExactlyOnceWith(
        new Date('2026-06-01T12:01:00.001Z'),
      );
    } finally {
      await handle.stop();
    }
  });

  it.each([NaN, -1, Infinity, 0])(
    'uses the five-minute fallback with an invalid source default of %s',
    async (defaultPollMs) => {
      define('invalid-default');
      const { runtime, observe } = open({ defaultPollMs });
      const start = Date.now();
      for (const elapsedMs of [0, 5_000, 10_000, 30_000, 299_999]) {
        vi.setSystemTime(start + elapsedMs);
        await runtime.tick(monitors, workspace);
      }
      expect(observe).toHaveBeenCalledOnce();

      const report = await runtime.explainMonitor({
        monitorId: 'invalid-default',
        monitorsDir: monitors,
        workspacePath: workspace,
      });
      expect(
        report.stages.find((stage) => stage.id === 'scheduling'),
      ).toMatchObject({
        details: {
          due: false,
          nextPollMs: 300_000,
          nextDueAt: new Date(start + 300_000).toISOString(),
        },
      });

      for (const elapsedMs of [300_000, 600_000]) {
        vi.setSystemTime(start + elapsedMs);
        await runtime.tick(monitors, workspace);
      }
      expect(observe).toHaveBeenCalledTimes(3);
    },
  );

  it('explains the first eligible tick when the plugin default is fractional', async () => {
    define('fractional-default');
    const { runtime, observe } = open({ defaultPollMs: 1_500.5 });
    const start = Date.now();
    await runtime.tick(monitors, workspace);
    vi.setSystemTime(start + 1_500);
    const nextDueAt = new Date(start + 1_501);

    const report = await runtime.explainMonitor({
      monitorId: 'fractional-default',
      monitorsDir: monitors,
      workspacePath: workspace,
    });
    expect(
      report.stages.find((stage) => stage.id === 'scheduling'),
    ).toMatchObject({
      details: {
        due: false,
        nextPollMs: 1_501,
        nextDueAt: nextDueAt.toISOString(),
      },
    });

    await runtime.tick(monitors, workspace);
    expect(observe).toHaveBeenCalledOnce();
    vi.setSystemTime(nextDueAt);
    await runtime.tick(monitors, workspace);
    expect(observe).toHaveBeenCalledTimes(2);
  });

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

  it('waits a full interval after a legacy observation stored at second precision', async () => {
    define('seconds', '  interval: 1s\n');
    const previous = open();
    previous.store.setMonitorState('seconds', workspace, {
      lastObservationAt: new Date('2026-06-01T12:00:00.900Z'),
      notifyState: {},
    });
    expect(
      previous.store.getMonitorState('seconds', workspace).lastObservationAt,
    ).toEqual(new Date('2026-06-01T12:00:00Z'));

    const { runtime, observe } = open();
    const nextDueAt = new Date('2026-06-01T12:00:01.999Z');
    for (const timestamp of ['12:00:01.000', '12:00:01.998']) {
      vi.setSystemTime(new Date(`2026-06-01T${timestamp}Z`));
      expect((await runtime.tick(monitors, workspace)).skippedMonitors).toEqual(
        [{ monitorId: 'seconds', nextDueAt }],
      );
    }
    expect(observe).not.toHaveBeenCalled();
    vi.setSystemTime(nextDueAt);
    expect((await runtime.tick(monitors, workspace)).evaluatedMonitors).toEqual(
      ['seconds'],
    );
    expect(observe).toHaveBeenCalledOnce();
  });

  it('keeps a zero interval immediately due with legacy observation state', async () => {
    define('seconds', '  interval: 0s\n');
    const { runtime, observe, store } = open();
    store.setMonitorState('seconds', workspace, {
      lastObservationAt: new Date(),
      notifyState: {},
    });
    expect((await runtime.tick(monitors, workspace)).evaluatedMonitors).toEqual(
      ['seconds'],
    );
    expect(observe).toHaveBeenCalledOnce();
  });

  it.each(['', noon])(
    'keeps plugin-owned cron and timezone with cadence %j',
    async (cadence) => {
      define(
        'plugin',
        '  cron: 42\n  timezone: America/Los_Angeles\n',
        cadence,
      );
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
        { cron: 42, timezone: 'America/Los_Angeles' },
        expect.anything(),
      );
    },
  );

  it('gives an edited target its own clock and remembers the retired target’s clock', async () => {
    define('lookup', '  target: old\n', 'cadence:\n  interval: 1h\n');
    const { runtime, observe } = open();
    await runtime.tick(monitors, workspace);
    vi.setSystemTime(new Date('2026-06-01T12:01:00Z'));
    define('lookup', '  target: new\n', 'cadence:\n  interval: 1h\n');
    await runtime.tick(monitors, workspace);
    define('lookup', '  target: old\n', 'cadence:\n  interval: 1h\n');
    await runtime.tick(monitors, workspace);
    expect(observe.mock.calls.map(([config]) => config['target'])).toEqual([
      'old',
      'new',
    ]);
  });

  it('keeps the target clock when adding canonical cadence to a legacy interval', async () => {
    define('lookup', '  target: same\n  interval: 1h\n');
    const { runtime, observe } = open();
    await runtime.tick(monitors, workspace);
    define(
      'lookup',
      '  target: same\n  interval: 1h\n',
      'cadence:\n  interval: 1h\n',
    );
    vi.setSystemTime(new Date('2026-06-01T12:01:55Z'));
    expect((await runtime.tick(monitors, workspace)).evaluatedMonitors).toEqual(
      [],
    );
    expect(observe).toHaveBeenCalledOnce();
  });

  it('preserves a source-owned interval declared through pattern properties', async () => {
    define('plugin', '  interval: 42\n');
    const { runtime, observe } = open({
      scopeSchema: {
        type: 'object',
        required: ['interval'],
        patternProperties: { '^interval$': { type: 'integer' } },
        additionalProperties: false,
      },
    });
    expect((await runtime.tick(monitors, workspace)).evaluatedMonitors).toEqual(
      ['plugin'],
    );
    expect(observe).toHaveBeenCalledWith({ interval: 42 }, expect.anything());
  });

  it('retires a live iterator on a target edit and reports a malformed cadence edit', async () => {
    define('lookup', '  target: old\n', 'cadence:\n  interval: 1s\n');
    const reads: unknown[] = [];
    const closed = vi.fn();
    const { runtime, observe } = open({
      watchMode: 'pull',
      async *watch(config) {
        try {
          for (;;) {
            reads.push(config['target']);
            yield { observations: [] };
          }
        } finally {
          closed();
        }
      },
    });
    const handle = await runtime.watchMonitors(monitors, workspace);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toEqual(['old']);
      define('lookup', '  target: new\n', 'cadence:\n  interval: 2s\n');
      vi.setSystemTime(new Date('2026-06-01T12:00:57Z'));
      expect(
        (await runtime.tick(monitors, workspace)).evaluatedMonitors,
      ).toEqual(['lookup']);
      expect(observe).toHaveBeenLastCalledWith(
        { target: 'new' },
        expect.anything(),
      );
      expect(closed).toHaveBeenCalledOnce();
      const successor = await runtime.watchMonitors(monitors, workspace);
      try {
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reads).toEqual(['old', 'new']);
        define('lookup', '  target: new\n', 'cadence:\n  interval: soon\n');
        expect(
          (await runtime.tick(monitors, workspace)).skippedMonitors,
        ).toEqual([
          {
            monitorId: 'lookup',
            validationError: expect.stringContaining('cadence'),
          },
        ]);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(reads).toEqual(['old', 'new']);
        expect(closed).toHaveBeenCalledTimes(2);
        expect(observe).toHaveBeenCalledOnce();
      } finally {
        await successor.stop();
      }
    } finally {
      await handle.stop();
    }
  });

  it.each([undefined, 'push'] as const)(
    'delivers legacy watch-only events with watch mode %s',
    async (watchMode) => {
      const file = define('legacy', '  interval: 1h\n');
      const backgroundRead = vi.fn();
      const watch = vi.fn(
        (_config: Record<string, unknown>, context: ObservationContext) => {
          const push = Promise.withResolvers<undefined>();
          const stopped = Promise.withResolvers<undefined>();
          const timer = setInterval(() => {
            backgroundRead();
            push.resolve(undefined);
          }, 10);
          context.signal?.addEventListener(
            'abort',
            () => {
              clearInterval(timer);
              push.resolve(undefined);
              stopped.resolve(undefined);
            },
            { once: true },
          );
          return (async function* () {
            yield { observations: [{ title: 'Watch-only first' }] };
            await push.promise;
            yield { observations: [{ title: 'Watch-only second' }] };
            await stopped.promise;
          })();
        },
      );
      const { runtime, observe } = open(
        watchMode ? { watch, watchMode } : { watch },
      );
      const handle = await runtime.watchMonitors(monitors, workspace);
      try {
        await vi.advanceTimersByTimeAsync(20);
        await runtime.tick(monitors, workspace);
        expect(handle.monitorIds).toEqual(['legacy']);
        expect(watch).toHaveBeenCalledOnce();
        expect(backgroundRead).toHaveBeenCalledTimes(2);
        expect(observe).not.toHaveBeenCalled();
        expect(
          runtime
            .listEvents({ monitorId: 'legacy', workspacePath: workspace })
            .map((event) => event.summary)
            .sort(),
        ).toEqual(['Watch-only first', 'Watch-only second']);

        rmSync(file);
        await runtime.tick(monitors, workspace);
        await vi.advanceTimersByTimeAsync(20);
        expect(backgroundRead).toHaveBeenCalledTimes(2);
      } finally {
        await handle.stop();
      }
    },
  );

  it('flushes a settled debounce hold while the watcher is waiting to pull', async () => {
    define(
      'lookup',
      '',
      'cadence:\n  interval: 1h\nnotify:\n  strategy: debounce\n  settle-for: 5s\n',
    );
    const pulled = vi.fn();
    const { runtime, store } = open({
      watchMode: 'pull',
      async *watch() {
        pulled();
        yield { observations: [{ title: 'Watch change' }] };
        pulled();
      },
    });
    const handle = await runtime.watchMonitors(monitors, workspace);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(
        store.getMonitorState('lookup', workspace).notifyState.pendingDebounce,
      ).toBeDefined();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        (await runtime.tick(monitors, workspace)).emittedEventIds,
      ).toHaveLength(1);
      expect(
        store.getMonitorState('lookup', workspace).notifyState.pendingDebounce,
      ).toBeUndefined();
      expect(pulled).toHaveBeenCalledOnce();
    } finally {
      await handle.stop();
    }
  });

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
      const { runtime, observe } = open({ watch, watchMode: 'pull' });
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
      watchMode: 'pull',
      async *watch(_config, { signal }) {
        try {
          pulled();
          yield {
            observations: [{ title: 'Pull-only event' }],
            nextState: { cursor: 1 },
          };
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
      expect(
        runtime.listEvents({ monitorId: 'watch', workspacePath: workspace }),
      ).toMatchObject([{ summary: 'Pull-only event' }]);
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
