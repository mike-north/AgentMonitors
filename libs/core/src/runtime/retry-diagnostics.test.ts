/**
 * Retained-work diagnostics remain actionable when definitions disappear or
 * break. Reports are workspace-isolated metadata reads, never recovery actions.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database as BetterSQLiteClient } from 'better-sqlite3';
import { createDb } from '../storage/db.js';
import * as monitorScanning from '../parser/scan-monitors.js';
import { SourceRegistry } from '../observation/registry.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';
import type { EnqueueMaterializationRetryInput } from './types.js';
import { failMaterializationRetry } from './retry-fixture.test-support.js';

/** Exact seconds make persisted lifecycle timestamps independently predictable. */
const NOW = new Date('2026-10-31T12:00:00Z');
const directories: string[] = [];
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** The source cannot run during diagnosis; an accidental observation fails loudly. */
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'retry-diagnostics-'));
  directories.push(root);
  const monitorsDir = path.join(root, 'monitors');
  const db = createDb(':memory:');
  // The branded public DB hides its native client; this test owns its lifetime.
  const client = (db as unknown as { $client: BetterSQLiteClient }).$client;
  cleanups.push(() => client.close());
  const store = new RuntimeStore(db);
  const registry = new SourceRegistry();
  for (const name of ['test-source', 'schedule']) {
    registry.register({
      name,
      scopeSchema: {
        type: 'object',
        properties: { requiredValue: { type: 'string' } },
        required: ['requiredValue'],
      },
      async observe() {
        throw new Error('Diagnostics must never observe');
      },
    });
  }
  return {
    root,
    monitorsDir,
    store,
    client,
    runtime: new AgentMonitorRuntime(store, registry, []),
  };
}

/** Private sentinels must never be copied from captured input into diagnostic output. */
function input(
  workspacePath: string | null,
  monitorId = 'retained',
  error = 'safe error',
): EnqueueMaterializationRetryInput {
  return {
    workspacePath,
    monitorId,
    sourceName: 'test-source',
    error,
    envelope: {
      monitor: {
        id: monitorId,
        displayName: 'PRIVATE-DISPLAY',
        filePath: '/PRIVATE/PATH',
        instructions: 'PRIVATE-INSTRUCTIONS',
        frontmatter: {
          watch: { type: 'test-source' },
          urgency: 'normal',
          urgencyMax: 'normal',
          baselineStrategy: 'incremental',
        },
      },
      observation: {
        title: 'PRIVATE-TITLE',
        payload: { secret: 'PRIVATE-PAYLOAD' },
        snapshotText: 'PRIVATE-SNAPSHOT',
      },
      observedAt: NOW,
      effectiveUrgency: 'normal',
    },
  };
}

/** All transitions use the public store API, keeping test state valid and durable. */
function seed(
  store: RuntimeStore,
  workspace: string | null,
  terminal: boolean,
  id = 'retained',
  error = 'safe error',
) {
  let row = store.enqueueMaterializationRetries(
    [input(workspace, id, error)],
    NOW,
  )[0];
  if (!row) throw new Error('Expected retained observation');
  if (terminal) {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      row = failMaterializationRetry(
        store,
        row.id,
        error,
        new Date(NOW.getTime() + attempt * 1000),
      );
    }
  }
  return row;
}

/** These fixtures reach each distinct definition/scheduling refusal boundary. */
type Definition =
  | 'valid'
  | 'missing'
  | 'parse'
  | 'duplicate'
  | 'unknown'
  | 'scope'
  | 'schedule';
function definition(
  monitorsDir: string,
  kind: Definition,
  id = 'retained',
): void {
  if (kind === 'missing') return;
  const directory = path.join(monitorsDir, id);
  mkdirSync(directory, { recursive: true });
  const source =
    kind === 'unknown'
      ? 'unregistered'
      : kind === 'schedule'
        ? 'schedule'
        : 'test-source';
  const content =
    kind === 'parse'
      ? '---\nwatch: [\n---\n'
      : [
          '---',
          'watch:',
          `  type: ${source}`,
          ...(kind === 'scope' ? [] : ['  requiredValue: supplied']),
          ...(kind === 'schedule'
            ? ['  cron: "* * * * *"', '  timezone: Not/AZone']
            : []),
          'urgency: normal',
          '---',
          'Current instructions.',
        ].join('\n');
  writeFileSync(path.join(directory, 'MONITOR.md'), content);
  if (kind === 'duplicate')
    writeFileSync(path.join(monitorsDir, `${id}.md`), content);
}

describe('retained-work diagnostics', () => {
  for (const kind of [
    'missing',
    'parse',
    'duplicate',
    'unknown',
    'scope',
    'schedule',
  ] as const) {
    for (const terminal of [false, true]) {
      it(`explains ${terminal ? 'terminal' : 'pending'} work despite ${kind} definition`, async () => {
        const { root, monitorsDir, store, runtime } = fixture();
        definition(monitorsDir, kind);
        const row = seed(store, root, terminal);
        const before = store.getMaterializationRetry(row.id);
        const report = await runtime.explainMonitor({
          monitorId: 'retained',
          monitorsDir,
          workspacePath: root,
          now: NOW,
        });
        expect(report.materializationRetries).toEqual({
          pending: terminal ? 0 : 1,
          terminal: terminal ? 1 : 0,
          bytes: row.envelopeBytes,
          records: [
            {
              id: row.id,
              status: row.status,
              attemptCount: row.attemptCount,
              nextAttemptAt: row.nextAttemptAt,
              lastError: row.lastError,
              createdAt: row.createdAt,
              updatedAt: row.updatedAt,
            },
          ],
        });
        expect(report.verdict.status).toBe('failure');
        expect(report.verdict.stage).toBe('definition');
        expect(JSON.stringify(report)).not.toContain('PRIVATE');
        expect(store.getMaterializationRetry(row.id)).toEqual(before);
        expect(store.listEvents()).toEqual([]);
      });
    }
  }

  it('shows missing, unparseable and ambiguous outboxes once without fabricated definitions', async () => {
    const { root, monitorsDir, store, runtime } = fixture();
    for (const kind of [
      'valid',
      'missing',
      'parse',
      'duplicate',
      'scope',
      'schedule',
    ] as const) {
      definition(monitorsDir, kind, kind);
      seed(store, root, true, kind);
    }
    const before = store.listMaterializationRetries({ workspacePath: root });
    const report = await runtime.doctorReport({
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });
    expect(report.orphanedMonitorWork?.map((group) => group.monitorId)).toEqual(
      ['duplicate', 'missing', 'parse'],
    );
    for (const group of report.orphanedMonitorWork ?? []) {
      expect(Object.keys(group).sort()).toEqual([
        'materializationRetries',
        'monitorId',
        'monitorKind',
      ]);
      expect(group.monitorKind).toBe('persistent');
      expect(group.materializationRetries?.terminal).toBe(1);
    }
    const summaries = [
      ...report.monitors.flatMap((monitor) =>
        monitor.materializationRetries ? [monitor.materializationRetries] : [],
      ),
      ...(report.orphanedMonitorWork ?? []).flatMap((group) =>
        group.materializationRetries ? [group.materializationRetries] : [],
      ),
    ];
    const ids = summaries.flatMap((summary) =>
      summary.records.map((row) => row.id),
    );
    expect(ids.sort()).toEqual(before.map((row) => row.id).sort());
    expect(
      report.monitors.some(
        (monitor) => monitor.id === 'missing' || monitor.id === 'parse',
      ),
    ).toBe(false);
    expect(report.parseErrors).toHaveLength(1);
    expect(report.duplicateIds).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain('PRIVATE');
    await runtime.doctorReport({ monitorsDir, workspacePath: root, now: NOW });
    expect(store.listMaterializationRetries({ workspacePath: root })).toEqual(
      before,
    );
  });

  for (const kind of ['valid', 'missing'] as const) {
    it(`isolates same-id ${kind} summaries by exact workspace`, async () => {
      const { root, monitorsDir, store, runtime } = fixture();
      definition(monitorsDir, kind);
      const second = path.join(root, 'second');
      const one = seed(store, root, false, 'retained', 'first-workspace');
      const two = seed(
        store,
        second,
        true,
        'retained',
        'second-workspace-longer',
      );
      seed(store, null, true, 'retained', 'NULL-scope');
      for (const [workspace, row] of [
        [root, one],
        [second, two],
      ] as const) {
        const report = await runtime.explainMonitor({
          monitorId: 'retained',
          monitorsDir,
          workspacePath: workspace,
          now: NOW,
        });
        const doctor = await runtime.doctorReport({
          monitorsDir,
          workspacePath: workspace,
          now: NOW,
        });
        const summary =
          kind === 'valid'
            ? doctor.monitors[0]?.materializationRetries
            : doctor.orphanedMonitorWork?.[0]?.materializationRetries;
        for (const found of [report.materializationRetries, summary]) {
          expect(found).toMatchObject({
            pending: row.status === 'pending' ? 1 : 0,
            terminal: row.status === 'terminal' ? 1 : 0,
            bytes: row.envelopeBytes,
          });
          expect(found?.records.map((record) => record.id)).toEqual([row.id]);
          expect(found?.records[0]?.lastError).toBe(row.lastError);
        }
      }
      const fallback = seed(
        store,
        monitorsDir,
        false,
        'retained',
        'fallback-only',
      );
      const report = await runtime.explainMonitor({
        monitorId: 'retained',
        monitorsDir,
        now: NOW,
      });
      expect(
        report.materializationRetries?.records.map((record) => record.id),
      ).toEqual([fallback.id]);
    });
  }

  it('normalizes legacy failure text at the diagnostic boundary without rewriting it', async () => {
    const { root, monitorsDir, store, client, runtime } = fixture();
    const row = seed(store, root, true);
    const legacyError = `legacy\u001b\u0085\u2028\u2029${'x'.repeat(1100)}`;
    // Simulate a row written by an older version before Unicode controls and
    // length were consistently bounded on every failure-update path.
    client
      .prepare(
        "UPDATE events_keys SET last_error = ? WHERE reaction = 'materialize'",
      )
      .run(legacyError);
    const expected = `legacy    ${'x'.repeat(1100)}`.slice(0, 1024);
    const explain = await runtime.explainMonitor({
      monitorId: 'retained',
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });
    const doctor = await runtime.doctorReport({
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });
    expect(explain.materializationRetries?.records[0]?.lastError).toBe(
      expected,
    );
    expect(
      doctor.orphanedMonitorWork?.[0]?.materializationRetries?.records[0]
        ?.lastError,
    ).toBe(expected);
    expect(store.getMaterializationRetry(row.id).lastError).toBe(expected);
    expect(client.prepare('SELECT last_error FROM events_keys').get()).toEqual({
      last_error: legacyError,
    });
  });

  it('discovers every outbox beyond the per-monitor row bound with no definitions directory', async () => {
    const { root, monitorsDir, store, runtime } = fixture();
    const rows = store.enqueueMaterializationRetries(
      Array.from({ length: 256 }, () => input(root, 'first')),
      NOW,
    );
    const last = seed(store, root, true, 'second');
    const report = await runtime.doctorReport({
      monitorsDir,
      workspacePath: root,
      now: NOW,
    });
    expect(report.monitorsDirExists).toBe(false);
    expect(report.monitors).toEqual([]);
    expect(report.orphanedMonitorWork?.map((group) => group.monitorId)).toEqual(
      ['first', 'second'],
    );
    expect(
      report.orphanedMonitorWork?.[0]?.materializationRetries?.records.map(
        (row) => row.id,
      ),
    ).toEqual(rows.map((row) => row.id));
    expect(
      report.orphanedMonitorWork?.[1]?.materializationRetries?.records.map(
        (row) => row.id,
      ),
    ).toEqual([last.id]);
  });
});

describe('durable retry status', () => {
  /** Own the writer and its on-disk database. */
  function diskFixture() {
    const directory = mkdtempSync(path.join(tmpdir(), 'retry-status-owned-'));
    directories.push(directory);
    const databasePath = path.join(directory, 'status.sqlite');
    const db = createDb(databasePath);
    // The public DB brand intentionally hides the driver.
    const client = (db as unknown as { $client: BetterSQLiteClient }).$client;
    cleanups.push(() => client.close());
    return { store: new RuntimeStore(db), databasePath };
  }

  it('makes a nonterminal failure visible to an independent reader before the writer closes', () => {
    const { store, databasePath } = diskFixture();
    const readerDb = createDb(databasePath);
    const readerClient = (
      readerDb as unknown as { $client: BetterSQLiteClient }
    ).$client;
    cleanups.push(() => readerClient.close());
    const reader = new RuntimeStore(readerDb);
    const row = seed(store, '/workspace', false);
    const failedAt = new Date('2026-10-31T12:00:02Z');
    failMaterializationRetry(store, row.id, 'new failure', failedAt);

    // Read the supported row before any later write can commit its diagnostics.
    expect(reader.getMaterializationRetry(row.id)).toMatchObject({
      status: 'pending',
      attemptCount: 1,
      lastError: 'new failure',
      nextAttemptAt: new Date('2026-10-31T12:00:07Z'),
    });
  });

  it('keeps pending and terminal totals, exact route isolation, and useful error text', () => {
    const { store } = diskFixture();
    const terminal = seed(
      store,
      '/workspace',
      true,
      'retained',
      'token=useful\ncontext',
    );
    const waiting = seed(store, '/workspace', false);
    seed(store, '/other', false);
    seed(store, null, false);
    seed(store, '/workspace', false, 'sibling');
    expect(store.materializationRetrySummary('retained', '/workspace')).toEqual(
      {
        pending: 1,
        terminal: 1,
        bytes: terminal.envelopeBytes + waiting.envelopeBytes,
        records: [
          {
            id: terminal.id,
            status: 'terminal',
            attemptCount: 5,
            nextAttemptAt: null,
            lastError: 'token=useful context',
            createdAt: NOW,
            updatedAt: new Date('2026-10-31T12:00:05Z'),
          },
          {
            id: waiting.id,
            status: 'pending',
            attemptCount: 0,
            nextAttemptAt: null,
            lastError:
              'Deferred behind an earlier observation that failed materialization.',
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      },
    );
  });
});

/**
 * Spec 002's exact retry summaries must describe retained work committed while
 * the same runtime awaits definition discovery. This tests one event-loop
 * interleaving, not a cross-process or multi-connection snapshot guarantee.
 */
describe('#495 explain scan/admission coherence', () => {
  /** A manually released scheduling boundary preserves real parser results. */
  function barrier() {
    let resolveBarrier: (() => void) | undefined;
    const promise = new Promise<void>((resolve) => {
      resolveBarrier = resolve;
    });
    return {
      promise,
      release() {
        if (!resolveBarrier) throw new Error('Barrier was not initialized');
        resolveBarrier();
      },
    };
  }

  /** Capture native durable evidence without reconstructing opaque retry data. */
  function rawEvidence(client: BetterSQLiteClient) {
    return {
      retries: client
        .prepare(
          `SELECT l.*, k.*, hex(l.data) AS data_hex, hex(k.last_error) AS error_hex
             FROM events_log l LEFT JOIN events_keys k ON k.key = l.key
            ORDER BY l.sequence`,
        )
        .all(),
      states: client.prepare('SELECT * FROM monitor_state ORDER BY id').all(),
      history: client
        .prepare('SELECT * FROM observation_history ORDER BY id')
        .all(),
      events: client.prepare('SELECT * FROM monitor_events ORDER BY id').all(),
    };
  }

  for (const kind of [
    'valid',
    'missing',
    'parse',
    'duplicate',
    'schedule',
  ] as const) {
    for (const interleaved of [false, true]) {
      it(`retains committed suffix metadata with ${kind} definition, ${interleaved ? 'admission during scan' : 'no interleaving'}`, async () => {
        const root = mkdtempSync(
          path.join(tmpdir(), 'explain-admission-owned-'),
        );
        directories.push(root);
        const monitorsDir = path.join(root, 'explained');
        const producerDir = path.join(root, 'producer');
        definition(producerDir, 'valid');
        definition(monitorsDir, kind);
        const db = createDb(path.join(root, 'owned.sqlite'));
        // Only this fixture owns the native connection used for independent
        // persistence evidence; all writes below use supported public APIs.
        const client = (db as unknown as { $client: BetterSQLiteClient })
          .$client;
        cleanups.push(() => client.close());
        const store = new RuntimeStore(db);
        const registry = new SourceRegistry();
        let sourceCalls = 0;
        registry.register({
          name: 'test-source',
          scopeSchema: { type: 'object' },
          async observe() {
            sourceCalls += 1;
            return {
              observations: [
                {
                  objectKey: 'prefix',
                  title: 'Committed prefix',
                  snapshotText: 'prefix',
                },
              ],
              nextState: { opaque: { cursor: 'OPAQUE-SOURCE-STATE' } },
            };
          },
        });
        registry.register({
          name: 'schedule',
          scopeSchema: { type: 'object' },
          async observe() {
            throw new Error('Invalid-schedule diagnosis must not observe');
          },
        });
        const runtime = new AgentMonitorRuntime(store, registry, []);
        const realScan = monitorScanning.scanMonitors;
        const captured = (await realScan(producerDir)).monitors[0]?.monitor;
        if (!captured)
          throw new Error('Expected a real parsed producer definition');
        const entered = barrier();
        const resume = barrier();
        let scanHeld = false;
        let prefixIds: string[] = [];
        let retryId = '';
        let expectedBytes = 0;
        const admit = async () => {
          const tick = await runtime.tick(producerDir, root);
          expect(tick.emittedEventIds).toHaveLength(1);
          expect(tick.erroredObservations).toEqual([]);
          prefixIds = tick.emittedEventIds;
          const row = store.enqueueMaterializationRetries(
            [
              {
                workspacePath: root,
                monitorId: captured.id,
                sourceName: 'test-source',
                error: 'retained suffix',
                envelope: {
                  monitor: captured,
                  observation: {
                    objectKey: 'suffix',
                    title: 'Retained suffix',
                    payload: { opaque: 'PRIVATE-RETRY-PAYLOAD' },
                  },
                  observedAt: NOW,
                  effectiveUrgency: 'normal',
                },
              },
            ],
            NOW,
          )[0];
          if (!row)
            throw new Error('Expected supported durable retry admission');
          retryId = row.id;
          expectedBytes = row.envelopeBytes;
        };
        if (!interleaved) await admit();
        const scanSpy = vi
          .spyOn(monitorScanning, 'scanMonitors')
          .mockImplementationOnce(async (directory) => {
            const parsed = await realScan(directory);
            scanHeld = true;
            entered.release();
            await resume.promise;
            return parsed;
          });
        try {
          const explaining = runtime.explainMonitor({
            monitorId: 'retained',
            monitorsDir,
            workspacePath: root,
            now: NOW,
          });
          await entered.promise;
          expect(scanHeld).toBe(true);
          if (interleaved) await admit();
          expect(sourceCalls).toBe(1);
          const before = rawEvidence(client);
          console.info(
            'explain/admission durable before',
            JSON.stringify({
              kind,
              interleaved,
              retryId,
              prefixIds,
              rows: before,
            }),
          );
          resume.release();
          const report = await explaining;
          const after = rawEvidence(client);
          console.info(
            'explain/admission result',
            JSON.stringify({
              kind,
              interleaved,
              retryId,
              prefixIds,
              report,
              rowsAfter: after,
            }),
          );
          expect(after).toEqual(before);
          expect(sourceCalls).toBe(1);
          expect(JSON.stringify(report)).not.toContain('PRIVATE-RETRY-PAYLOAD');
          expect.soft(report.materializationRetries).toMatchObject({
            pending: 1,
            terminal: 0,
            bytes: expectedBytes,
          });
          expect
            .soft(report.materializationRetries?.records.map((row) => row.id))
            .toEqual([retryId]);
          if (kind === 'valid') {
            expect(report.events.map((event) => event.id)).toEqual(prefixIds);
            expect(report.observations).toHaveLength(1);
            expect
              .soft(
                report.stages.find((stage) => stage.id === 'materialization'),
              )
              .toMatchObject({
                status: 'pending',
                details: { pending: 1, records: [{ id: retryId }] },
              });
          } else {
            expect(report.events).toEqual([]);
            expect(report.verdict).toMatchObject({
              status: 'failure',
              stage: 'definition',
            });
          }
        } finally {
          resume.release();
          scanSpy.mockRestore();
        }
      });
    }
  }
});
