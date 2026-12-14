import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Database as BetterSQLiteClient } from 'better-sqlite3';
import { afterEach, onTestFinished, vi, type TestContext } from 'vitest';
import { getCurrentTest } from 'vitest/suite';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import type {
  ObservationContext,
  ObservationResult,
} from '../observation/types.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

/** Admission time of the first span. Retry backoff is measured from here. @internal */
export const RETRY_START_MS = Date.parse('2026-08-13T18:00:00.100Z');

/** Keep native Date instances for retry envelopes and leave timers running. @internal */
export function stubClock(mode: 'fixed' | 'real-time' = 'fixed') {
  const readTime =
    mode === 'real-time' ? Date.now.bind(Date) : () => RETRY_START_MS;
  let offset = 0;
  const now = () => readTime() + offset;
  vi.stubGlobal(
    'Date',
    new Proxy(Date, {
      construct(target, args: unknown[]) {
        return Reflect.construct(
          target,
          args.length === 0 ? [now()] : args,
        ) as Date;
      },
      get(target, key, receiver: unknown): unknown {
        return key === 'now' ? now : Reflect.get(target, key, receiver);
      },
    }),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return {
    advance(ms: number) {
      offset += ms;
    },
  };
}

/** A temporary root and its reopenable database. @internal */
export interface RetryDatabase {
  root: string;
  monitorsDir: string;
  openDb(): { client: BetterSQLiteClient; store: RuntimeStore };
}

const databaseCleanups = new WeakMap<TestContext, (() => void)[]>();

// This hook is registered after the isolation hook, so it runs first and
// closes SQLite while the case directory still exists.
afterEach((context) => {
  const cleanups = databaseCleanups.get(context) ?? [];
  databaseCleanups.delete(context);
  for (const cleanup of cleanups) cleanup();
});

/** Own the test's database and all connections, including those after a reopen. @internal */
export function createRetryDatabase(
  prefix: string,
  filename = 'runtime.db',
): RetryDatabase {
  const test = getCurrentTest();
  if (!test) throw new Error('A retry database must be created within a test');
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const monitorsDir = path.join(root, 'monitors');
  const dbPath = path.join(root, filename);
  const clients: BetterSQLiteClient[] = [];
  const cleanups = databaseCleanups.get(test.context) ?? [];
  cleanups.push(() => {
    for (const client of clients) if (client.open) client.close();
    rmSync(root, { recursive: true, force: true });
  });
  databaseCleanups.set(test.context, cleanups);
  return {
    root,
    monitorsDir,
    openDb() {
      const db = createDb(dbPath);
      // The branded RuntimeDb hides the driver. Tests inspect durable rows directly.
      const client = (db as unknown as { $client: BetterSQLiteClient }).$client;
      clients.push(client);
      return { client, store: new RuntimeStore(db) };
    },
  };
}

/** Write the single-monitor definition used by the artifact fixtures. @internal */
export function writeArtifactMonitor(
  monitorsDir: string,
  type: string,
  monitorId: string,
): void {
  mkdirSync(path.join(monitorsDir, monitorId), { recursive: true });
  writeFileSync(
    path.join(monitorsDir, monitorId, 'MONITOR.md'),
    `---
name: ${monitorId}
watch:
  type: ${type}
  interval: 1s
urgency: normal
---
Handle it.
`,
    'utf8',
  );
}

/** `summary` names the item in assertions. `objectKey` is its identity. @internal */
export interface ArtifactItem {
  summary: string;
  objectKey: string;
}

/** The observation emitted by the artifact poll and watch sources. @internal */
export function artifactObservation(item: ArtifactItem) {
  return {
    title: item.summary,
    summary: item.summary,
    objectKey: item.objectKey,
    snapshotText: `${item.summary}-state`,
  };
}

/** The artifact polling runtime and its test-owned resources. @internal */
export interface PollFixture extends RetryDatabase {
  client: BetterSQLiteClient;
  store: RuntimeStore;
  registry: SourceRegistry;
  runtime: AgentMonitorRuntime;
  observeCalls(): number;
}

/** Each poll emits the span at its persisted cursor and advances it. @internal */
export function pollSetup(
  prefix: string,
  monitorId: string,
  spansFor: (root: string) => ArtifactItem[][],
): PollFixture {
  const database = createRetryDatabase(prefix);
  const spans = spansFor(database.root);
  writeArtifactMonitor(database.monitorsDir, 'artifact-poll', monitorId);
  const { client, store } = database.openDb();
  let observeCalls = 0;
  const registry = new SourceRegistry();
  registry.register({
    name: 'artifact-poll',
    scopeSchema: { type: 'object' },
    stateful: true,
    observe(_config, context: ObservationContext): Promise<ObservationResult> {
      observeCalls += 1;
      const cursor =
        (context.previousState as { cursor?: number } | undefined)?.cursor ?? 0;
      return Promise.resolve({
        observations: (spans[cursor] ?? []).map(artifactObservation),
        nextState: { cursor: cursor + 1 },
      });
    },
  });
  const runtime = new AgentMonitorRuntime(store, registry, [claudeCodeAdapter]);
  return {
    ...database,
    client,
    store,
    registry,
    runtime,
    observeCalls: () => observeCalls,
  };
}

/** Event summaries in materialization order. @internal */
export function eventSummaries(client: BetterSQLiteClient, monitorId?: string) {
  const filter = monitorId === undefined ? '' : 'WHERE monitor_id = ?';
  const bindings = monitorId === undefined ? [] : [monitorId];
  return client
    .prepare<string[], { summary: string }>(
      `SELECT summary FROM monitor_events ${filter} ORDER BY sequence`,
    )
    .all(...bindings)
    .map(({ summary }) => summary);
}
