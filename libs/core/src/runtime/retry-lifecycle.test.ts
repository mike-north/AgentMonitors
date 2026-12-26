/**
 * Outcome tests for the retry lifecycle: retained work survives every failed
 * transition, and only an atomic event commit may consume a pending record.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Database as BetterSQLiteClient } from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import { AgentMonitorRuntime } from './service.js';
import { MaterializationRetryNotFoundError, RuntimeStore } from './store.js';
import type {
  EnqueueMaterializationRetryInput,
  MonitorEventRecord,
} from './types.js';
import {
  completeMaterializationRetry,
  failMaterializationRetry,
  rearmMaterializationRetry,
  failRetainedRemoval,
} from './retry-fixture.test-support.js';

/** Deterministic times keep persisted second-resolution backoff assertions exact. */
const NOW = new Date('2026-10-31T12:00:00Z');
const clients: BetterSQLiteClient[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) {
    if (client.open) client.close();
  }
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** Each fixture owns its connections so reopen checks never reuse process-local state. */
function open(databasePath = ':memory:') {
  const db = createDb(databasePath);
  const client = (db as unknown as { $client: BetterSQLiteClient }).$client;
  clients.push(client);
  return { store: new RuntimeStore(db), client };
}

/** The stored observation and resulting event share one explicit route and object identity. */
function retryInput(): EnqueueMaterializationRetryInput {
  return {
    workspacePath: '/workspace',
    monitorId: 'retry-monitor',
    sourceName: 'test-source',
    error: 'first failure',
    envelope: {
      monitor: {
        id: 'retry-monitor',
        displayName: 'Retry monitor',
        filePath: '/workspace/MONITOR.md',
        instructions: 'Inspect changes.',
        frontmatter: {
          watch: { type: 'test-source' },
          urgency: 'normal',
          urgencyMax: 'normal',
          baselineStrategy: 'incremental',
        },
      },
      observation: {
        objectKey: 'object',
        title: 'Changed',
        snapshotText: 'after',
      },
      observedAt: NOW,
      effectiveUrgency: 'normal',
    },
  };
}

function eventInput(): Omit<MonitorEventRecord, 'id'> {
  return {
    workspacePath: '/workspace',
    monitorId: 'retry-monitor',
    sourceName: 'test-source',
    urgency: 'normal',
    title: 'Changed',
    body: 'Inspect changes.',
    summary: 'Object changed',
    payload: {},
    snapshotMetadata: {},
    snapshotText: 'after',
    diffText: null,
    objectKey: 'object',
    baselineStrategy: 'incremental',
    queryScope: {},
    tags: [],
    createdAt: NOW,
  };
}

function enqueue(store: RuntimeStore): string {
  const row = store.enqueueMaterializationRetries([retryInput()], NOW)[0];
  if (!row) throw new Error('Expected durable retry');
  return row.id;
}

/** Reach the terminal state through public failed-attempt transitions. */
function terminalize(store: RuntimeStore, id: string): void {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    failMaterializationRetry(store, id, `failure ${String(attempt)}`, NOW);
  }
}

function openLead(store: RuntimeStore): string {
  return store.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: 'retry-lead',
      workspacePath: '/workspace',
    }),
  ).id;
}

describe('retry lifecycle safety', () => {
  it('keeps terminal work unchanged until explicitly rearmed before completion', () => {
    const { store } = open();
    const id = enqueue(store);
    terminalize(store, id);
    const terminal = store.getMaterializationRetry(id);
    expect(() => completeMaterializationRetry(store, id, eventInput())).toThrow(
      'terminal',
    );
    expect(store.getMaterializationRetry(id)).toEqual(terminal);
    expect(store.listEvents()).toEqual([]);
    rearmMaterializationRetry(store, id, NOW);
    const event = completeMaterializationRetry(store, id, eventInput());
    expect(store.getEventById(event.id)).toEqual(event);
    expect(store.listMaterializationRetries()).toEqual([]);
  });

  it('leaves the next retry alone when another process completed the first', () => {
    const { store } = open();
    const [first, second] = [enqueue(store), enqueue(store)];
    completeMaterializationRetry(store, first, eventInput());
    const next = store.getMaterializationRetry(second);
    expect(() =>
      completeMaterializationRetry(store, first, eventInput()),
    ).toThrow(MaterializationRetryNotFoundError);
    expect(next.attemptCount).toBe(0);
    expect(store.getMaterializationRetry(second)).toEqual(next);
  });

  it('refuses a retry that must wait for an older one, without an attempt', () => {
    const { store } = open();
    const [first, second] = [enqueue(store), enqueue(store)];
    const before = store.listMaterializationRetries();
    expect(() =>
      completeMaterializationRetry(store, second, eventInput()),
    ).toThrow('must wait for an older one');
    expect(store.listMaterializationRetries()).toEqual(before);
    expect(before.map(({ id }) => id)).toEqual([first, second]);
  });

  it('rolls an attempt back with the transaction around it', () => {
    const { store, client } = open();
    const id = enqueue(store);
    const before = store.getMaterializationRetry(id);
    expect(() =>
      client.transaction(() => {
        completeMaterializationRetry(store, id, eventInput());
        throw new Error('outer failure');
      })(),
    ).toThrow('outer failure');
    expect(store.listEvents()).toEqual([]);
    expect(store.getMaterializationRetry(id)).toEqual(before);
  });

  // Callers may bypass TypeScript; only a synchronous materialization completes.
  it.each([
    ['a promise', () => Promise.resolve({ event: eventInput() })],
    ['no event', () => 'fake success'],
  ])('keeps the retry when its render returns %s', async (_label, render) => {
    const { store } = open();
    const id = enqueue(store);
    expect(() => {
      Reflect.apply(store.attemptMaterializationRetry, store, [id, render]);
    }).toThrow();
    await Promise.resolve();
    expect(store.listEvents()).toEqual([]);
    expect(store.getMaterializationRetry(id)).toMatchObject({
      status: 'pending',
      attemptCount: 1,
    });
  });

  it.each(['workspacePath', 'monitorId', 'sourceName', 'objectKey'] as const)(
    'cannot consume a retry by materializing a different %s',
    (field) => {
      const { store } = open();
      const id = enqueue(store);
      expect(() =>
        completeMaterializationRetry(store, id, {
          ...eventInput(),
          [field]: 'another-route',
        }),
      ).toThrow();
      expect(store.getMaterializationRetry(id).status).toBe('pending');
      expect(store.listEvents()).toEqual([]);
    },
  );

  it.each([undefined, '', 'explicit-key'])(
    'accepts the real runtime materialization for observation object key %s',
    async (objectKey) => {
      const monitorsDir = mkdtempSync(
        path.join(tmpdir(), 'retry-object-identity-'),
      );
      directories.push(monitorsDir);
      const monitorDir = path.join(monitorsDir, 'retry-monitor');
      mkdirSync(monitorDir);
      writeFileSync(
        path.join(monitorDir, 'MONITOR.md'),
        `---
name: Retry monitor
watch:
  type: test-source
urgency: normal
---
Inspect changes.
`,
      );
      const observation = {
        title: 'Changed',
        snapshotText: 'after',
        ...(objectKey === undefined ? {} : { objectKey }),
      };
      const registry = new SourceRegistry();
      registry.register({
        name: 'test-source',
        scopeSchema: { type: 'object' },
        async observe() {
          return { observations: [observation] };
        },
      });
      const runtimeStore = open().store;
      const runtime = new AgentMonitorRuntime(runtimeStore, registry, [
        claudeCodeAdapter,
      ]);
      const tick = await runtime.tick(monitorsDir, '/workspace');
      expect(tick.emittedEventIds).toHaveLength(1);
      const rendered = runtimeStore.listEvents()[0];
      if (!rendered) throw new Error('Expected a real runtime event');
      expect(rendered.objectKey).toBe(objectKey ?? rendered.monitorId);

      // A separate database receives the already rendered event so the test
      // cannot invent a key convention independently of runtime materialization.
      const completionStore = open().store;
      const retained = retryInput();
      retained.envelope.observation = observation;
      const retry = completionStore.enqueueMaterializationRetries(
        [retained],
        NOW,
      )[0];
      if (!retry) throw new Error('Expected retained observation');
      const completed = completeMaterializationRetry(
        completionStore,
        retry.id,
        rendered,
      );
      expect(completed.objectKey).toBe(rendered.objectKey);
      expect(
        completionStore.latestSnapshot(
          'retry-monitor',
          rendered.objectKey ?? '',
          '/workspace',
        ),
      ).toEqual({ content: 'after' });
      expect(completionStore.listMaterializationRetries()).toEqual([]);
    },
  );

  it('rolls back event, projection, cursor, snapshot and retry deletion together', () => {
    const { store, client } = open();
    const sessionId = openLead(store);
    const id = enqueue(store);
    const before = store.getMaterializationRetry(id);
    // Fail after insertEvent has actually written every materialization table.
    const repairRemoval = failRetainedRemoval(client, 'retry deletion failed');
    expect(() =>
      completeMaterializationRetry(store, id, eventInput(), {
        previousContent: 'before',
      }),
    ).toThrow('retry deletion failed');
    expect(store.getMaterializationRetry(id)).toEqual({
      ...before,
      attemptCount: 1,
      lastError: 'retry deletion failed',
      nextAttemptAt: expect.any(Date),
      updatedAt: expect.any(Date),
    });
    expect(store.listEvents()).toEqual([]);
    expect(store.listEvents({ sessionId })).toEqual([]);
    expect(
      store.getSessionObjectCursor(
        sessionId,
        'retry-monitor',
        'object',
        '/workspace',
      ),
    ).toBeNull();
    expect(
      store.latestSnapshot('retry-monitor', 'object', '/workspace'),
    ).toBeNull();
    expect(store.projectedSessionIdsForLastEvent()).toEqual([]);
    repairRemoval();
    const event = completeMaterializationRetry(store, id, eventInput(), {
      previousContent: 'before',
    });
    expect(store.listEvents({ sessionId }).map((record) => record.id)).toEqual([
      event.id,
    ]);
    expect(
      store.latestSnapshot('retry-monitor', 'object', '/workspace'),
    ).toEqual({ content: 'after' });
    expect(
      store.getSessionObjectCursor(
        sessionId,
        'retry-monitor',
        'object',
        '/workspace',
      )?.baselineContent,
    ).toBe('before');
    expect(store.projectedSessionIdsForLastEvent()).toEqual([sessionId]);
    expect(store.listMaterializationRetries()).toEqual([]);
  });

  it('retains the exact retry when materialization itself fails', () => {
    const { store, client } = open();
    const sessionId = openLead(store);
    const id = enqueue(store);
    const before = store.getMaterializationRetry(id);
    client.exec(
      "CREATE TRIGGER fail_retry_snapshot BEFORE INSERT ON monitor_snapshots BEGIN SELECT RAISE(ABORT, 'snapshot write failed'); END",
    );
    expect(() => completeMaterializationRetry(store, id, eventInput())).toThrow(
      'snapshot write failed',
    );
    expect(store.getMaterializationRetry(id)).toEqual({
      ...before,
      attemptCount: 1,
      lastError: 'snapshot write failed',
      nextAttemptAt: expect.any(Date),
      updatedAt: expect.any(Date),
    });
    expect(store.listEvents()).toEqual([]);
    expect(store.listEvents({ sessionId })).toEqual([]);
    expect(
      store.getSessionObjectCursor(
        sessionId,
        'retry-monitor',
        'object',
        '/workspace',
      ),
    ).toBeNull();
    expect(
      store.latestSnapshot('retry-monitor', 'object', '/workspace'),
    ).toBeNull();
  });

  it('preserves failed, terminal, rearmed and completed states across real database reopen', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'retry-lifecycle-'));
    directories.push(directory);
    const databasePath = path.join(directory, 'state.db');
    let current = open(databasePath);
    const sessionId = openLead(current.store);
    const id = enqueue(current.store);
    const failed = failMaterializationRetry(
      current.store,
      id,
      'failed once',
      NOW,
    );
    current.client.close();
    current = open(databasePath);
    expect(current.store.getMaterializationRetry(id)).toEqual(failed);
    expect(
      current.store.listMaterializationRetries({
        dueAt: new Date(NOW.getTime() + 4999),
      }),
    ).toEqual([]);
    expect(
      current.store
        .listMaterializationRetries({ dueAt: new Date(NOW.getTime() + 5000) })
        .map((row) => row.id),
    ).toEqual([id]);
    for (let attempt = 1; attempt < 5; attempt += 1)
      failMaterializationRetry(current.store, id, 'still failed', NOW);
    const terminal = current.store.getMaterializationRetry(id);
    current.client.close();
    current = open(databasePath);
    expect(current.store.getMaterializationRetry(id)).toEqual(terminal);
    expect(
      current.store.listMaterializationRetries({
        dueAt: new Date('2100-01-01'),
      }),
    ).toEqual([]);
    const rearmed = rearmMaterializationRetry(
      current.store,
      id,
      new Date(NOW.getTime() + 60000),
    );
    current.client.close();
    current = open(databasePath);
    expect(current.store.getMaterializationRetry(id)).toEqual(rearmed);
    expect(rearmed).toMatchObject({
      status: 'pending',
      attemptCount: 0,
      lastError: 'still failed',
      nextAttemptAt: new Date(NOW.getTime() + 61000),
    });
    const event = completeMaterializationRetry(current.store, id, eventInput());
    current.client.close();
    current = open(databasePath);
    expect(current.store.listMaterializationRetries()).toEqual([]);
    expect(current.store.getEventById(event.id)).toEqual(event);
    expect(
      current.store.listEvents({ sessionId }).map((record) => record.id),
    ).toEqual([event.id]);
    expect(
      current.store.latestSnapshot('retry-monitor', 'object', '/workspace'),
    ).toEqual({ content: 'after' });
    expect(
      current.store.getSessionObjectCursor(
        sessionId,
        'retry-monitor',
        'object',
        '/workspace',
      )?.baselineContent,
    ).toBe('after');
  });

  it('never makes work due before the full delay at subsecond admission, failure or rearm', () => {
    const { store } = open();
    const now = new Date(NOW.getTime() + 850);
    const row = store.enqueueMaterializationRetries([retryInput()], now)[0];
    if (!row) throw new Error('Expected retry');
    const assertNotEarly = (delay: number) => {
      expect(
        store.listMaterializationRetries({
          dueAt: new Date(now.getTime() + delay - 1),
        }),
      ).toEqual([]);
      const deadline = store.getMaterializationRetry(row.id).nextAttemptAt;
      expect(deadline?.getTime()).toBeGreaterThanOrEqual(now.getTime() + delay);
      if (!deadline) throw new Error('Expected deadline');
      expect(
        store
          .listMaterializationRetries({ dueAt: deadline })
          .map((record) => record.id),
      ).toEqual([row.id]);
    };
    assertNotEarly(1000);
    failMaterializationRetry(store, row.id, 'failed', now);
    assertNotEarly(5000);
    for (let attempt = 1; attempt < 5; attempt += 1)
      failMaterializationRetry(store, row.id, 'failed', now);
    rearmMaterializationRetry(store, row.id, now);
    assertNotEarly(1000);
  });

  it('sanitizes and bounds diagnostics on failed-attempt updates', () => {
    const { store } = open();
    const id = enqueue(store);
    const record = failMaterializationRetry(
      store,
      id,
      `bad\u0000\n\u001b\u007f\u0085\u2028\u2029${'x'.repeat(2000)}`,
      NOW,
    );
    expect(record.lastError).toHaveLength(1024);
    expect(record.lastError).toBe(`bad${' '.repeat(7)}${'x'.repeat(1014)}`);
  });

  it('exposes typed, stable not-found and lifecycle errors', () => {
    const { store } = open();
    for (const operation of [
      () => store.getMaterializationRetry('absent'),
      () => failMaterializationRetry(store, 'absent', 'failure'),
      () => rearmMaterializationRetry(store, 'absent'),
      () => completeMaterializationRetry(store, 'absent', eventInput()),
    ]) {
      expect(operation).toThrow(
        expect.objectContaining({
          name: 'MaterializationRetryNotFoundError',
          code: 'materialization_retry_not_found',
          retryId: 'absent',
        }),
      );
    }
    const id = enqueue(store);
    expect(() => rearmMaterializationRetry(store, id)).toThrow(
      expect.objectContaining({
        name: 'MaterializationRetryTransitionError',
        code: 'materialization_retry_invalid_transition',
        retryId: id,
      }),
    );
    terminalize(store, id);
    for (const operation of [
      () => failMaterializationRetry(store, id, 'failure'),
      () => completeMaterializationRetry(store, id, eventInput()),
    ]) {
      expect(operation).toThrow(
        expect.objectContaining({
          name: 'MaterializationRetryTransitionError',
          code: 'materialization_retry_invalid_transition',
          retryId: id,
        }),
      );
    }
  });
});
