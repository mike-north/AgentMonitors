/** A held debounce batch is never overtaken by a newer observation (002 §4.1, issue #883). */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { SourceRegistry } from '../observation/registry.js';
import type { Observation } from '../observation/types.js';
import { createDb } from '../storage/db.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

let workspace: string;
let monitors: string;

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), 'held-batch-order-'));
  monitors = path.join(workspace, 'monitors');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

function define(frontmatter: string): void {
  const directory = path.join(monitors, 'notes');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'MONITOR.md'),
    `---\nwatch:\n  type: fixture\ncadence:\n  interval: 1s\n${frontmatter}---\nReport changes.\n`,
  );
}

/** A state of one object, reported by its content. */
function state(content: string, salience?: 'high'): Observation {
  return {
    title: content,
    summary: content,
    objectKey: 'notes.md',
    snapshotText: `${content}\n`,
    ...(salience ? { salience } : {}),
  };
}

/** Open the runtime on the workspace database, as a daemon start does. */
function open(polls: Observation[][]) {
  const registry = new SourceRegistry();
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    observe: () => Promise.resolve({ observations: polls.shift() ?? [] }),
  });
  const store = new RuntimeStore(createDb(path.join(workspace, 'runtime.db')));
  return new AgentMonitorRuntime(store, registry, [claudeCodeAdapter]);
}

function openSession(runtime: AgentMonitorRuntime): string {
  return runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: 'held-batch-order',
      workspacePath: workspace,
    }),
  ).id;
}

async function tickAfter(runtime: AgentMonitorRuntime, ms: number) {
  vi.setSystemTime(Date.now() + ms);
  return await runtime.tick(monitors, workspace);
}

/** Stored events in durable order, which snapshots, diffs and cursors follow. */
function storedEvents() {
  const db = new Database(path.join(workspace, 'runtime.db'), {
    readonly: true,
  });
  try {
    return db
      .prepare<
        [],
        { summary: string; urgency: string; diff: string | null }
      >('SELECT summary, urgency, diff_text AS diff FROM monitor_events ORDER BY sequence')
      .all();
  } finally {
    db.close();
  }
}

const storedSummaries = () => storedEvents().map(({ summary }) => summary);

describe('held batch order', () => {
  it.each(['normal..high', 'low..high'])(
    'stores a held high event before a newer immediate one with urgency %s',
    async (urgency) => {
      define(`urgency: ${urgency}\n`);
      const polls = [
        [state('v1')],
        [state('deleted', 'high')],
        [state('v2')],
        [state('v3')],
      ];
      const runtime = open(polls);
      openSession(runtime);

      await runtime.tick(monitors, workspace);
      expect((await tickAfter(runtime, 3_000)).emittedEventIds).toEqual([]);
      expect((await tickAfter(runtime, 3_000)).emittedEventIds).toHaveLength(2);
      // Past the original settle deadline: nothing older may still arrive.
      await tickAfter(runtime, 20_000);

      const events = storedEvents();
      expect(events.map(({ summary }) => summary)).toEqual([
        'v1',
        'deleted',
        'v2',
        'v3',
      ]);
      expect(events[1]?.urgency).toBe('high');
      expect(events[3]?.diff).toBe('- 1: v2\n+ 1: v3');
    },
  );

  it('keeps the order when the daemon restarts between the hold and the newer event', async () => {
    define('urgency: normal..high\n');
    const before = open([[state('v1')], [state('deleted', 'high')]]);
    openSession(before);
    await before.tick(monitors, workspace);
    await tickAfter(before, 3_000);

    const after = open([[state('v2')]]);
    await tickAfter(after, 3_000);
    await tickAfter(after, 20_000);

    expect(storedSummaries()).toEqual(['v1', 'deleted', 'v2']);
  });

  it('keeps the order within one poll that returns both', async () => {
    define('urgency: normal..high\n');
    const runtime = open([[state('deleted', 'high'), state('v2')]]);
    openSession(runtime);
    await runtime.tick(monitors, workspace);
    await tickAfter(runtime, 20_000);

    expect(storedSummaries()).toEqual(['deleted', 'v2']);
  });

  it('never delivers the held state after the newer one was claimed under net', async () => {
    define('urgency: normal..high\nbaseline-strategy: net\n');
    const runtime = open([
      [state('v1')],
      [state('deleted', 'high')],
      [state('v2')],
    ]);
    const sessionId = openSession(runtime);
    await runtime.tick(monitors, workspace);
    await tickAfter(runtime, 3_000);
    await tickAfter(runtime, 3_000);

    const recap = runtime.claimDelivery(sessionId, 'post-compact');
    expect(recap?.events?.map(({ summary }) => summary)).toEqual(['v2']);
    await tickAfter(runtime, 20_000);
    expect(runtime.claimDelivery(sessionId, 'turn-interruptible')).toBeNull();
  });

  it('keeps later normal observations in the batch under an explicit debounce', async () => {
    define('urgency: normal..high\nnotify:\n  strategy: debounce\n  settle-for: 15s\n');
    const runtime = open([[state('deleted', 'high')], [state('v2')]]);
    openSession(runtime);
    await runtime.tick(monitors, workspace);
    expect((await tickAfter(runtime, 3_000)).emittedEventIds).toEqual([]);
    expect((await tickAfter(runtime, 15_000)).emittedEventIds).toHaveLength(2);

    expect(storedSummaries()).toEqual(['deleted', 'v2']);
  });
});
