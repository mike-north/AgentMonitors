/**
 * Tests for `AgentMonitorRuntime.doctorReport()` — the workspace-wide,
 * durable-state health report behind `agentmonitors doctor` (issue #267).
 *
 * Assertions trace to docs/specs/005-cli-reference.md §14 ("doctor") and the
 * per-monitor rollup contract there; they are written from the spec, not from
 * whatever the implementation currently emits.
 *
 * @see docs/specs/005-cli-reference.md
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import type {
  ObservationResult,
  ObservationSource,
} from '../observation/types.js';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { RuntimeStore } from './store.js';
import { AgentMonitorRuntime } from './service.js';
import {
  MATERIALIZATION_RETRY_MAX_ATTEMPTS,
  type StoredObservationEnvelope,
} from './types.js';
import { failMaterializationRetry } from './retry-fixture.test-support.js';

const NOW = new Date('2026-07-12T12:00:00.000Z');

/** A non-stateful source that emits one observation per tick (materializes an event). */
const firingSource: ObservationSource = {
  name: 'test-firing',
  scopeSchema: { type: 'object', properties: {} },
  async observe(): Promise<ObservationResult> {
    return {
      observations: [
        { title: 'Something changed', summary: 'Something changed' },
      ],
    };
  },
};

function makeRuntime(dbPath: string): AgentMonitorRuntime {
  const db = createDb(dbPath);
  const registry = new SourceRegistry();
  registry.register(firingSource);
  return new AgentMonitorRuntime(new RuntimeStore(db), registry, [
    claudeCodeAdapter,
  ]);
}

function writeMonitor(
  monitorsDir: string,
  id: string,
  frontmatter: string[],
): void {
  const dir = path.join(monitorsDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'MONITOR.md'),
    ['---', ...frontmatter, '---', 'Handle it.', ''].join('\n'),
    'utf-8',
  );
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'agentmon-doctor-'));
  tempDirs.push(dir);
  return dir;
}

describe('AgentMonitorRuntime.doctorReport', () => {
  it('rolls up an observed monitor with its lead-session delivery counts (spec 005 §14)', async () => {
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors');
    writeMonitor(monitorsDir, 'watch-src', [
      'name: Watch source',
      'watch:',
      '  type: test-firing',
      'urgency: normal',
    ]);

    const runtime = makeRuntime(':memory:');
    // Open a lead session BEFORE the tick so the emitted event projects into it.
    runtime.openSession(
      claudeCodeAdapter.createSessionInput({
        hostSessionId: 'doctor-lead',
        workspacePath: root,
      }),
    );
    const tick = await runtime.tick(monitorsDir, root);
    expect(tick.emittedEventIds).toHaveLength(1);

    const report = await runtime.doctorReport({
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });

    expect(report.monitorsDirExists).toBe(true); // §14: directory found
    expect(report.hasLeadSession).toBe(true); // §14: lead session present
    expect(report.leadSessions).toHaveLength(1);
    expect(report.invalidCount).toBe(0);
    expect(report.monitors).toHaveLength(1);

    const monitor = report.monitors[0];
    expect(monitor?.id).toBe('watch-src'); // id = folder name (001 §)
    expect(monitor?.sourceName).toBe('test-firing'); // source type
    expect(monitor?.urgency).toBe('normal');
    expect(monitor?.valid).toBe(true);
    expect(monitor?.neverObserved).toBe(false); // it was observed on the tick
    expect(monitor?.lastObservedAt).toBeInstanceOf(Date);
    expect(monitor?.lastEventAt).toBeInstanceOf(Date);
    // The projected event is unread for the lead session — claiming ≠ acking (000 AP).
    expect(monitor?.delivery).toEqual({
      unread: 1,
      claimed: 0,
      acknowledged: 0,
      netSuppressed: 0,
    });
    expect(monitor?.materializationRetries).toEqual({
      pending: 0,
      terminal: 0,
      bytes: 0,
      records: [],
    });
  });

  it('reports safe pending and terminal retry metadata through explain and doctor', async () => {
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors');
    for (const id of ['pending-retry', 'terminal-retry']) {
      writeMonitor(monitorsDir, id, [
        `name: ${id}`,
        'watch:',
        '  type: test-firing',
        'urgency: normal',
      ]);
    }

    const dbPath = path.join(root, 'agentmon.db');
    const store = new RuntimeStore(createDb(dbPath));
    const enqueue = (monitorId: string) => {
      const envelope: StoredObservationEnvelope = {
        monitor: {
          id: monitorId,
          displayName: monitorId,
          filePath: path.join(monitorsDir, monitorId, 'MONITOR.md'),
          instructions: 'Handle it.',
          frontmatter: {
            watch: { type: 'test-firing' },
            urgency: 'normal',
            urgencyMax: 'normal',
            baselineStrategy: 'incremental',
          },
        },
        observation: {
          title: 'private retry title',
          payload: { secret: 'private retry payload' },
        },
        observedAt: NOW,
        effectiveUrgency: 'normal',
      };
      const record = store.enqueueMaterializationRetries(
        [
          {
            workspacePath: root,
            monitorId,
            sourceName: 'test-firing',
            envelope,
            error: `${monitorId} failed`,
          },
        ],
        NOW,
      )[0];
      if (!record) throw new Error('expected a retry record');
      return record;
    };
    const pending = enqueue('pending-retry');
    let terminal = enqueue('terminal-retry');
    for (
      let attempt = 0;
      attempt < MATERIALIZATION_RETRY_MAX_ATTEMPTS;
      attempt += 1
    )
      terminal = failMaterializationRetry(
        store,
        terminal.id,
        'terminal retry failed',
        new Date(NOW.getTime() + attempt + 1),
      );

    const runtime = makeRuntime(dbPath);
    const pendingExplain = await runtime.explainMonitor({
      monitorId: 'pending-retry',
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });
    const terminalExplain = await runtime.explainMonitor({
      monitorId: 'terminal-retry',
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });
    expect(
      pendingExplain.stages.find((stage) => stage.id === 'materialization'),
    ).toMatchObject({ status: 'pending' });
    expect(
      terminalExplain.stages.find((stage) => stage.id === 'materialization'),
    ).toMatchObject({ status: 'failure' });
    expect(pendingExplain.materializationRetries?.records[0]?.id).toBe(
      pending.id,
    );
    expect(terminalExplain.materializationRetries?.records[0]).toMatchObject({
      id: terminal.id,
      status: 'terminal',
      attemptCount: MATERIALIZATION_RETRY_MAX_ATTEMPTS,
      lastError: 'terminal retry failed',
    });

    const doctor = await runtime.doctorReport({
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });
    expect(
      doctor.monitors.find((monitor) => monitor.id === 'pending-retry')
        ?.materializationRetries,
    ).toMatchObject({ pending: 1, terminal: 0 });
    expect(
      doctor.monitors.find((monitor) => monitor.id === 'terminal-retry')
        ?.materializationRetries,
    ).toMatchObject({ pending: 0, terminal: 1 });
    expect(JSON.stringify(doctor)).not.toContain('private retry payload');
  });

  it('marks a never-ticked monitor as never observed with next-due = now when due (spec 005 §14)', async () => {
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors');
    writeMonitor(monitorsDir, 'idle', [
      'name: Idle',
      'watch:',
      '  type: test-firing',
      'urgency: normal',
    ]);

    const runtime = makeRuntime(':memory:');
    const report = await runtime.doctorReport({
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });

    expect(report.hasLeadSession).toBe(false); // no session opened → marker
    const monitor = report.monitors[0];
    expect(monitor?.neverObserved).toBe(true);
    expect(monitor?.lastObservedAt).toBeUndefined();
    expect(monitor?.lastEventAt).toBeUndefined();
    expect(monitor?.due).toBe(true); // never observed → due on the next tick
    // A due monitor's next-due is "now" (scheduling stage semantics reused).
    expect(monitor?.nextDueAt?.toISOString()).toBe(NOW.toISOString());
    expect(monitor?.delivery).toEqual({
      unread: 0,
      claimed: 0,
      acknowledged: 0,
      netSuppressed: 0,
    });
  });

  it('reports an unknown-source monitor as invalid with a validation error (spec 005 §14)', async () => {
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors');
    writeMonitor(monitorsDir, 'mystery', [
      'name: Mystery',
      'watch:',
      '  type: not-a-real-source',
      'urgency: normal',
    ]);

    const runtime = makeRuntime(':memory:');
    const report = await runtime.doctorReport({
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });

    expect(report.invalidCount).toBe(1);
    const monitor = report.monitors[0];
    expect(monitor?.valid).toBe(false);
    expect(monitor?.validationError).toContain('not-a-real-source');
  });

  // Issue #297: scheduleForMonitor() never throws — an invalid IANA timezone
  // surfaces as `PollingDecision.error` instead. `doctor` is a diagnostic
  // surface like `explain`; it must never crash on one bad monitor's config,
  // and must report the timezone failure through the SAME valid/validationError
  // shape as any other authoring error, alongside an unaffected sibling.
  it('reports an invalid schedule timezone as invalid without crashing, isolated from a healthy sibling (issue #297)', async () => {
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors');
    writeMonitor(monitorsDir, 'aaa-bad-timezone', [
      'name: Bad timezone',
      'watch:',
      '  type: schedule',
      "  cron: '* * * * *'",
      '  timezone: Not/AZone',
      'urgency: normal',
    ]);
    writeMonitor(monitorsDir, 'zzz-works', [
      'name: Works fine',
      'watch:',
      '  type: test-firing',
      'urgency: normal',
    ]);

    const registry = new SourceRegistry();
    registry.register(firingSource);
    registry.register({
      name: 'schedule',
      scopeSchema: { type: 'object', properties: {} },
      observe: () => Promise.resolve({ observations: [] }),
    });
    const runtime = new AgentMonitorRuntime(
      new RuntimeStore(createDb(':memory:')),
      registry,
      [claudeCodeAdapter],
    );

    const report = await runtime.doctorReport({
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });

    expect(report.invalidCount).toBe(1);
    const byId = new Map(report.monitors.map((m) => [m.id, m]));
    const badTimezone = byId.get('aaa-bad-timezone');
    expect(badTimezone?.valid).toBe(false);
    expect(badTimezone?.validationError).toContain('Not/AZone');

    // The healthy sibling is unaffected — reported valid, with its own cadence.
    const works = byId.get('zzz-works');
    expect(works?.valid).toBe(true);
    expect(works?.validationError).toBeUndefined();
  });

  it('describes cadence from the cron for schedule monitors and the interval otherwise', async () => {
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors');
    // Interval source (registered) → cadence "every 5m".
    writeMonitor(monitorsDir, 'interval-mon', [
      'name: Interval',
      'watch:',
      '  type: test-firing',
      '  interval: 5m',
      'urgency: normal',
    ]);
    // Schedule monitor (unregistered source, but cadence is read from the cron).
    writeMonitor(monitorsDir, 'schedule-mon', [
      'name: Scheduled',
      'watch:',
      '  type: schedule',
      "  cron: '0 9 * * 1-5'",
      '  timezone: UTC',
      'urgency: normal',
    ]);

    const runtime = makeRuntime(':memory:');
    const report = await runtime.doctorReport({
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });

    const byId = new Map(report.monitors.map((m) => [m.id, m]));
    expect(byId.get('interval-mon')?.cadence).toBe('every 5m');
    expect(byId.get('schedule-mon')?.cadence).toBe("cron '0 9 * * 1-5' (UTC)");
  });

  it('reports monitorsDirExists=false and no monitors when the directory is missing (spec 005 §14)', async () => {
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors'); // never created

    const runtime = makeRuntime(':memory:');
    const report = await runtime.doctorReport({
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });

    expect(report.monitorsDirExists).toBe(false);
    expect(report.monitors).toHaveLength(0);
    expect(report.invalidCount).toBe(0);
  });
});

describe('doctorReport source health (003 §2.9)', () => {
  function setup(
    describeHealth: NonNullable<ObservationSource['describeHealth']>,
  ) {
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors');
    const dbPath = path.join(root, 'agentmon.db');
    const registry = new SourceRegistry();
    registry.register({
      name: 'test-health',
      scopeSchema: {
        type: 'object',
        properties: { interval: { type: 'string' } },
        additionalProperties: false,
      },
      describeHealth,
      async observe(): Promise<ObservationResult> {
        return { observations: [], nextState: { from: 'tick' } };
      },
    });
    const runtime = new AgentMonitorRuntime(
      new RuntimeStore(createDb(dbPath)),
      registry,
      [claudeCodeAdapter],
    );
    const monitor = (id: string, extra: string[] = []) => {
      writeMonitor(monitorsDir, id, [
        'watch:',
        '  type: test-health',
        ...extra,
        'urgency: normal',
      ]);
    };
    const report = async (workspacePath = root) =>
      runtime.doctorReport({ monitorsDir, workspacePath, now: NOW });
    return { root, monitorsDir, runtime, monitor, report };
  }

  const problem = { severity: 'failure', message: 'broken' } as const;

  it('judges the state stored for the reported workspace and names the file', async () => {
    const { root, monitorsDir, runtime, monitor, report } = setup(
      (_config, state) =>
        (state as { from?: string } | undefined)?.from === 'tick'
          ? problem
          : undefined,
    );
    monitor('m');
    await runtime.tick(monitorsDir, root);

    expect((await report()).monitors[0]).toMatchObject({
      sourceHealth: problem,
      filePath: path.join(monitorsDir, 'm', 'MONITOR.md'),
    });
    const other = (await report(path.join(root, 'other'))).monitors[0];
    expect(other).not.toHaveProperty('sourceHealth');
    expect(other).not.toHaveProperty('filePath');
  });

  it('swallows a describeHealth that throws', async () => {
    const { monitor, report } = setup(() => {
      throw new Error('bad state');
    });
    monitor('m');
    const [rollup] = (await report()).monitors;
    expect(rollup?.id).toBe('m');
    expect(rollup).not.toHaveProperty('sourceHealth');
  });

  it('skips invalid and duplicated definitions', async () => {
    const { monitorsDir, monitor, report } = setup(() => problem);
    monitor('invalid', ['  unknown-key: 1']);
    monitor('dup');
    writeFileSync(
      path.join(monitorsDir, 'dup.md'),
      '---\nwatch:\n  type: test-health\nurgency: normal\n---\nHandle it.\n',
      'utf-8',
    );
    const { monitors, duplicateIds } = await report();
    expect(duplicateIds.map(({ id }) => id)).toEqual(['dup']);
    expect(monitors.map(({ id }) => id)).toContain('invalid');
    expect(monitors.filter((m) => m.sourceHealth)).toEqual([]);
  });
});

describe('doctorReport observationError (005 doctor, 002 §15)', () => {
  it('records a returned failure as errored, keeps its events, and clears on success', async () => {
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors');
    let failure: string | undefined = 'exit 3';
    const registry = new SourceRegistry();
    registry.register({
      name: 'test-failing',
      scopeSchema: { type: 'object', properties: {} },
      async observe(): Promise<ObservationResult> {
        return {
          observations: [{ title: 'changed', summary: 'changed' }],
          ...(failure !== undefined ? { failure } : {}),
        };
      },
    });
    const runtime = new AgentMonitorRuntime(
      new RuntimeStore(createDb(path.join(root, 'agentmon.db'))),
      registry,
      [claudeCodeAdapter],
    );
    writeMonitor(monitorsDir, 'm', [
      'watch:',
      '  type: test-failing',
      'urgency: normal',
    ]);
    const report = () =>
      runtime.doctorReport({ monitorsDir, workspacePath: root });

    const tick = await runtime.tick(monitorsDir, root);
    expect(tick.emittedEventIds).toHaveLength(1);
    expect(tick.erroredObservations).toEqual([
      { monitorId: 'm', message: 'exit 3' },
    ]);
    expect(runtime.listObservationHistory({ monitorId: 'm' })[0]).toMatchObject(
      { result: 'errored', observationData: { error: 'exit 3', emitted: 1 } },
    );
    expect((await report()).monitors[0]).toMatchObject({
      observationError: 'exit 3',
      filePath: path.join(monitorsDir, 'm', 'MONITOR.md'),
    });

    failure = undefined;
    await runtime.tick(monitorsDir, root, { force: true });
    expect((await report()).monitors[0]).not.toHaveProperty('observationError');
  });
});

describe('doctorReport lastObservedAt after an errored run (005 §15)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the time of the run when a loss is recorded after it', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00Z') });
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors');
    let fails = false;
    const registry = new SourceRegistry();
    registry.register({
      name: 'test-throwing',
      scopeSchema: { type: 'object', properties: {} },
      async observe(): Promise<ObservationResult> {
        if (fails) throw new Error('down');
        return { observations: [] };
      },
    });
    const store = new RuntimeStore(createDb(path.join(root, 'agentmon.db')));
    const runtime = new AgentMonitorRuntime(store, registry, [
      claudeCodeAdapter,
    ]);
    writeMonitor(monitorsDir, 'm', [
      'watch:',
      '  type: test-throwing',
      'urgency: normal',
    ]);
    await runtime.tick(monitorsDir, root, { force: true });
    fails = true;
    vi.setSystemTime(new Date('2026-01-01T01:00Z'));
    await runtime.tick(monitorsDir, root, { force: true });
    vi.setSystemTime(new Date('2026-01-01T02:00Z'));
    store.recordObservationHistory({
      monitorId: 'm',
      workspacePath: root,
      sourceName: 'test-throwing',
      result: 'errored',
      observationData: { error: 'skipped', skipped: true },
    });

    const report = await runtime.doctorReport({
      monitorsDir,
      workspacePath: root,
    });
    expect(report.monitors[0]?.lastObservedAt).toEqual(
      new Date('2026-01-01T01:00Z'),
    );
  });
});

describe('a usable result from a nonzero exit (003 §11.5, 005 §6)', () => {
  it('records the exit status, not an error, and explain names it', async () => {
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors');
    const registry = new SourceRegistry();
    registry.register({
      name: 'test-exit',
      scopeSchema: { type: 'object', properties: {} },
      async observe(): Promise<ObservationResult> {
        return {
          observations: [],
          execution: {
            failed: true,
            exitCode: 1,
            stdoutExcerpt: '',
            stderrExcerpt: '',
          },
        };
      },
    });
    const runtime = new AgentMonitorRuntime(
      new RuntimeStore(createDb(path.join(root, 'agentmon.db'))),
      registry,
      [claudeCodeAdapter],
    );
    writeMonitor(monitorsDir, 'm', [
      'watch:',
      '  type: test-exit',
      'urgency: normal',
    ]);

    const tick = await runtime.tick(monitorsDir, root);

    expect(tick.erroredObservations).toEqual([]);
    expect(runtime.listObservationHistory({ monitorId: 'm' })[0]).toMatchObject(
      { result: 'no-change', observationData: { exitCode: 1 } },
    );
    const explained = await runtime.explainMonitor({
      monitorsDir,
      monitorId: 'm',
      workspacePath: root,
    });
    expect(
      explained.stages.find((stage) => stage.id === 'observation')?.reason,
    ).toContain('exited 1, no change');
  });

  it('records nothing for a run that shutdown cancelled', async () => {
    const root = scratch();
    const monitorsDir = path.join(root, '.claude', 'monitors');
    const registry = new SourceRegistry();
    registry.register({
      name: 'test-cancelled',
      scopeSchema: { type: 'object', properties: {} },
      observe: () =>
        Promise.reject(
          Object.assign(new Error('cancelled'), {
            name: 'ObservationCancelledError',
          }),
        ),
    });
    const runtime = new AgentMonitorRuntime(
      new RuntimeStore(createDb(path.join(root, 'agentmon.db'))),
      registry,
      [claudeCodeAdapter],
    );
    writeMonitor(monitorsDir, 'm', [
      'watch:',
      '  type: test-cancelled',
      'urgency: normal',
    ]);

    const tick = await runtime.tick(monitorsDir, root);

    expect(tick.erroredObservations).toEqual([]);
    expect(runtime.listObservationHistory({ monitorId: 'm' })).toEqual([]);
  });
});
