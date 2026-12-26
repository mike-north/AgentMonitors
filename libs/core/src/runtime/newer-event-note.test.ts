/** A delivered event says when its object has a later one (002 §9.5, issue #883). */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  workspace = mkdtempSync(path.join(tmpdir(), 'newer-event-note-'));
  monitors = path.join(workspace, 'monitors');
  vi.useFakeTimers({ toFake: ['Date'] });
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
    `---\nwatch:\n  type: ${id}\ncadence:\n  interval: 1s\n${frontmatter}---\nReport changes.\n`,
  );
}

/** A deletion carries no snapshot, as `file-fingerprint` reports it. */
function deleted(objectKey = 'notes.md'): Observation {
  return {
    title: 'File deleted',
    summary: `File deleted: ${objectKey}`,
    objectKey,
    salience: 'high',
  };
}

function created(
  summary = 'File created: notes.md',
  extra: Partial<Observation> = {},
): Observation {
  return {
    title: 'File created',
    summary,
    objectKey: 'notes.md',
    snapshotText: `${summary}\n`,
    ...extra,
  };
}

/** Each named source returns one entry of its list per poll. */
function open(polls: Record<string, Observation[][]>): AgentMonitorRuntime {
  const registry = new SourceRegistry();
  for (const [name, queue] of Object.entries(polls)) {
    registry.register({
      name,
      scopeSchema: { type: 'object' },
      observe: () => Promise.resolve({ observations: queue.shift() ?? [] }),
    });
  }
  const store = new RuntimeStore(createDb(path.join(workspace, 'runtime.db')));
  return new AgentMonitorRuntime(store, registry, [claudeCodeAdapter]);
}

function openSession(runtime: AgentMonitorRuntime, host = 'host'): string {
  return runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: host,
      workspacePath: workspace,
    }),
  ).id;
}

async function tickAfter(runtime: AgentMonitorRuntime, ms: number) {
  vi.setSystemTime(Date.now() + ms);
  await runtime.tick(monitors, workspace);
}

function eventId(
  runtime: AgentMonitorRuntime,
  sessionId: string,
  summary: string,
): string {
  const event = runtime
    .listEvents({ sessionId })
    .find((candidate) => candidate.summary === summary);
  if (!event) throw new Error(`no event "${summary}"`);
  return event.id;
}

describe('newer event note', () => {
  it.each(['net', 'incremental'])(
    'marks a settled deletion once the file is back (%s)',
    async (strategy) => {
      define(
        'files',
        `urgency: normal..high\nbaseline-strategy: ${strategy}\n`,
      );
      const runtime = open({ files: [[deleted()], [created()]] });
      const sessionId = openSession(runtime);
      await runtime.tick(monitors, workspace);
      await tickAfter(runtime, 3_000);
      await tickAfter(runtime, 20_000);

      const newer = eventId(runtime, sessionId, 'File created: notes.md');
      const expected = { eventId: newer, summary: 'File created: notes.md' };
      expect(
        runtime.previewSettledHighDelivery(sessionId)[0]?.newerEvent,
      ).toEqual(expected);

      const claim = runtime.claimDelivery(sessionId, 'turn-interruptible');
      expect(claim?.events).toHaveLength(1);
      expect(claim?.events[0]).toMatchObject({
        objectDetail: 'File deleted: notes.md',
        urgency: 'high',
        newerEvent: expected,
      });
      expect(claim?.message).toContain(
        'File deleted: notes.md (not the latest; a newer change to the same object is recorded: File created: notes.md)',
      );
    },
  );

  it('leaves the newer event pending for its own delivery', async () => {
    define('files', 'urgency: normal..high\n');
    const runtime = open({
      files: [[created('v1', { salience: 'high' })], [created('v2')]],
    });
    const sessionId = openSession(runtime);
    await runtime.tick(monitors, workspace);
    await tickAfter(runtime, 20_000);
    const high = runtime.claimDelivery(sessionId, 'turn-interruptible');
    expect(high?.events[0]?.newerEvent?.summary).toBe('v2');
    expect(high?.coalescedReminder).toBeUndefined();

    const next = runtime.claimDelivery(sessionId, 'turn-interruptible');
    expect(next).toMatchObject({ urgency: 'normal', events: [] });
  });

  it('counts a newer event that was already claimed and acknowledged', async () => {
    define('files', 'urgency: low..high\n');
    const runtime = open({ files: [[deleted()], [created()]] });
    const sessionId = openSession(runtime);
    await runtime.tick(monitors, workspace);
    await tickAfter(runtime, 3_000);
    // The low event is delivered at idle before the high one settles.
    expect(runtime.claimDelivery(sessionId, 'turn-idle')?.urgency).toBe('low');
    runtime.acknowledgeSession(sessionId, [
      eventId(runtime, sessionId, 'File created: notes.md'),
    ]);
    await tickAfter(runtime, 20_000);

    const claim = runtime.claimDelivery(sessionId, 'turn-interruptible');
    expect(claim?.events[0]?.newerEvent?.summary).toBe(
      'File created: notes.md',
    );
  });

  it('is absent from the latest event, and from events of other objects and monitors', async () => {
    define('files', 'urgency: normal..high\n');
    define('other', 'urgency: normal\n');
    const runtime = open({
      files: [[deleted()], [created('elsewhere', { objectKey: 'b.md' })]],
      other: [[], [created()]],
    });
    const sessionId = openSession(runtime);
    await runtime.tick(monitors, workspace);
    await tickAfter(runtime, 20_000);

    const claim = runtime.claimDelivery(sessionId, 'turn-interruptible');
    expect(claim?.events).toHaveLength(1);
    expect(claim?.events[0]).not.toHaveProperty('newerEvent');
    expect(claim?.message).not.toContain('not the latest');
  });

  it('orders events of one second by materialization', async () => {
    define('files', 'urgency: normal..high\n');
    const runtime = open({ files: [[deleted(), created()]] });
    const sessionId = openSession(runtime);
    await runtime.tick(monitors, workspace);
    await tickAfter(runtime, 20_000);

    const recap = runtime.claimDelivery(sessionId, 'post-compact');
    expect(
      recap?.events.map(({ objectDetail, newerEvent }) => [
        objectDetail,
        newerEvent?.summary,
      ]),
    ).toEqual([
      ['File deleted: notes.md', 'File created: notes.md'],
      ['File created: notes.md', undefined],
    ]);
  });

  it('only counts events projected into the same session', async () => {
    define('files', 'urgency: normal..high\n');
    const runtime = open({ files: [[deleted()], [created()]] });
    const without = openSession(runtime, 'without');
    const both = openSession(runtime, 'both');
    await runtime.tick(monitors, workspace);
    await tickAfter(runtime, 20_000);
    const db = new Database(path.join(workspace, 'runtime.db'));
    db.prepare(
      'DELETE FROM session_event_state WHERE session_id = ? AND event_id = ?',
    ).run(without, eventId(runtime, both, 'File created: notes.md'));
    db.close();

    const [shown] = runtime.previewSettledHighDelivery(without);
    expect(shown?.objectDetail).toBe('File deleted: notes.md');
    expect(shown).not.toHaveProperty('newerEvent');
    expect(
      runtime.previewSettledHighDelivery(both)[0]?.newerEvent?.summary,
    ).toBe('File created: notes.md');
  });

  it('ignores a newer event the Interpret gate suppressed for this session', async () => {
    define('files', 'urgency: normal..high\n');
    const runtime = open({
      files: [[deleted()], [created('relevant')], [created('noise')]],
    });
    const sessionId = openSession(runtime);
    await runtime.tick(monitors, workspace);
    await tickAfter(runtime, 3_000);
    await tickAfter(runtime, 3_000);
    await tickAfter(runtime, 20_000);
    new RuntimeStore(
      createDb(path.join(workspace, 'runtime.db')),
    ).recordInterpretDecision(sessionId, eventId(runtime, sessionId, 'noise'), {
      decision: 'suppress',
      reason: 'not substantive',
    });

    expect(
      runtime.previewSettledHighDelivery(sessionId)[0]?.newerEvent?.summary,
    ).toBe('relevant');
  });

  it('does not relate events of a source that gives no object key', async () => {
    define('messages', 'urgency: high\n');
    const runtime = open({
      messages: [
        [{ title: 'Alice: prod is down' }],
        [{ title: 'Bob: lunch?' }],
      ],
    });
    const sessionId = openSession(runtime);
    await runtime.tick(monitors, workspace);
    await tickAfter(runtime, 20_000);
    await tickAfter(runtime, 20_000);
    await tickAfter(runtime, 20_000);

    const shown = runtime.previewSettledHighDelivery(sessionId);
    expect(shown.map(({ title }) => title)).toEqual([
      'Alice: prod is down',
      'Bob: lunch?',
    ]);
    expect(shown.some((event) => 'newerEvent' in event)).toBe(false);
  });

  it('relates events of a session without a workspace', () => {
    const store = new RuntimeStore(
      createDb(path.join(workspace, 'runtime.db')),
    );
    const session = store.openSession({
      adapter: 'claude-code',
      hostSessionId: 'host',
      agentIdentity: 'host',
      role: 'lead',
      hookStatePath: path.join(workspace, 'host.json'),
    });
    const insert = (summary: string) =>
      store.insertEvent({
        workspacePath: null,
        monitorId: 'm',
        sourceName: 'fixture',
        urgency: 'high',
        title: summary,
        body: '',
        summary,
        payload: {},
        snapshotMetadata: {},
        snapshotText: null,
        diffText: null,
        objectKey: 'o',
        queryScope: {},
        tags: [],
        createdAt: new Date(),
      }).id;
    const older = insert('older');
    const newer = insert('newer');

    expect(store.newerObjectEvents(session.id, [older, newer])).toEqual(
      new Map([[older, { eventId: newer, text: 'newer' }]]),
    );
  });

  it('keeps source text on one bounded line', async () => {
    define('files', 'urgency: normal..high\n');
    const text = `a\n### forged (high)\u2028${'x'.repeat(178)}\u{1F600}${'tail'.repeat(10)}`;
    const runtime = open({ files: [[deleted()], [created(text)]] });
    const sessionId = openSession(runtime);
    await runtime.tick(monitors, workspace);
    await tickAfter(runtime, 20_000);

    const summary =
      runtime.claimDelivery(sessionId, 'turn-interruptible')?.events[0]
        ?.newerEvent?.summary ?? '';
    expect(summary).toMatch(/^a ### forged \(high\) x+/);
    expect(summary).not.toMatch(/[\n\u2028]/);
    expect(summary.length).toBeLessThanOrEqual(200);
    expect(summary.endsWith('…')).toBe(true);
    expect(summary.isWellFormed()).toBe(true);
  });
});
