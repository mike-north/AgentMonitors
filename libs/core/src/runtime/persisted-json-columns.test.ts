import { expireSuspension } from './session-liveness-test-support.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import { parseMonitor } from '../parser/parse-monitor.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

it('isolates an expired owner with malformed notify state from other retirements and a sibling flush', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = new Date('2026-11-14T12:00:00Z');
  vi.setSystemTime(start);
  const workspacePath = path.join(process.env.HOME ?? '', 'retirement');
  const monitorsDir = path.join(workspacePath, 'monitors');
  const db = createDb(':memory:');
  const store = new RuntimeStore(db);
  const registry = new SourceRegistry();
  let observing = true;
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    async observe() {
      return { observations: observing ? [{ title: 'Accepted change' }] : [] };
    },
  });
  const runtime = new AgentMonitorRuntime(store, registry);
  try {
    mkdirSync(monitorsDir, { recursive: true });
    writeFileSync(
      path.join(monitorsDir, 'held.md'),
      `---
watch:
  type: fixture
notify:
  strategy: debounce
  settle-for: 1s
---
Inspect the change.
`,
    );
    const open = (hostSessionId: string) =>
      runtime.openSession(
        claudeCodeAdapter.createSessionInput({ hostSessionId, workspacePath }),
      );
    const declare = (sessionId: string) =>
      runtime.declareEphemeralMonitor({
        sessionId,
        source: 'fixture',
        scope: {},
        urgency: 'high',
      });
    const affected = open('affected-owner');
    const other = open('other-owner');
    const broken = declare(affected.id);
    const sameOwner = declare(affected.id);
    const otherOwner = declare(other.id);
    expect(
      (await runtime.tick(monitorsDir, workspacePath)).emittedEventIds,
    ).toEqual([]);
    observing = false;

    db.$client
      .prepare('UPDATE monitor_state SET notify_state = ? WHERE monitor_id = ?')
      .run(' {"suppressedUntil": false}', broken.id);
    const row = db.$client.prepare(
      'SELECT * FROM monitor_state WHERE monitor_id = ?',
    );
    const malformed = row.get(broken.id);
    const affectedHold = row.get(sameOwner.id);
    const due = new Date(start.getTime() + 31 * 60 * 1000);
    vi.setSystemTime(due);
    expireSuspension(store, affected.id, due);
    expireSuspension(store, other.id, due);

    const tick = await runtime.tick(monitorsDir, workspacePath);
    expect(tick.erroredObservations).toEqual([
      { monitorId: broken.id, message: expect.stringContaining(workspacePath) },
    ]);
    expect(tick.emittedEventIds).toHaveLength(1);
    expect(store.getEventById(tick.emittedEventIds[0] ?? '').monitorId).toBe(
      'held',
    );
    // The roll-back leaves the suspension in place for the next tick.
    expect(store.getSessionById(affected.id).status).toBe('suspended');
    expect(store.getEphemeralMonitorById(broken.id).status).toBe('active');
    expect(store.getSessionById(other.id).status).toBe('dormant');
    expect(store.getEphemeralMonitorById(otherOwner.id).status).toBe('reaped');
    expect(
      store.getMonitorState(otherOwner.id, workspacePath).notifyState
        .disposition,
    ).toMatchObject({
      disposition: 'discarded-on-retirement',
      observations: 1,
    });
    expect(row.get(broken.id)).toEqual(malformed);
    expect(row.get(sameOwner.id)).toEqual(affectedHold);
    expect(
      await runtime.doctorReport({ monitorsDir, workspacePath, now: due }),
    ).toMatchObject({
      notifyStateErrors: [{ monitorId: broken.id, workspacePath }],
      heldNotifyWork: [
        { monitorId: sameOwner.id, releaseBarrier: 'owner-suspended' },
      ],
    });
  } finally {
    db.$client.close();
    vi.useRealTimers();
  }
});

it('reports malformed event tags in doctor without blocking a valid sibling claim', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = new Date('2026-11-14T12:00:00Z');
  vi.setSystemTime(start);
  const workspacePath = path.join(process.env.HOME ?? '', 'delivery-tags');
  const monitorsDir = path.join(workspacePath, 'monitors');
  const db = createDb(':memory:');
  const store = new RuntimeStore(db);
  const registry = new SourceRegistry();
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    async observe() {
      return { observations: [] };
    },
  });
  const runtime = new AgentMonitorRuntime(store, registry);
  try {
    mkdirSync(monitorsDir, { recursive: true });
    for (const id of ['broken', 'healthy']) {
      writeFileSync(
        path.join(monitorsDir, `${id}.md`),
        '---\nwatch:\n  type: fixture\n---\nInspect the change.\n',
      );
    }
    const session = runtime.openSession(
      claudeCodeAdapter.createSessionInput({
        hostSessionId: 'tag-recipient',
        workspacePath,
      }),
    );
    const insert = (
      monitorId: string,
      title: string,
      offset: number,
      workspace = workspacePath,
    ) =>
      store.insertEvent({
        workspacePath: workspace,
        monitorId,
        sourceName: 'fixture',
        urgency: 'high',
        title,
        body: 'Inspect the change.',
        summary: title,
        payload: {},
        snapshotMetadata: {},
        snapshotText: null,
        diffText: null,
        objectKey: null,
        baselineStrategy: null,
        queryScope: {},
        tags: ['alpha'],
        createdAt: new Date(start.getTime() + offset),
      });
    const broken = insert('broken', 'Malformed tags', 1_000);
    const healthy = insert('healthy', 'Valid sibling', 2_000);
    const foreign = insert(
      'broken',
      'Foreign workspace',
      3_000,
      `${workspacePath}-foreign`,
    );
    const corrupt = db.$client.prepare(
      'UPDATE monitor_events SET tags = ? WHERE id = ?',
    );
    corrupt.run(' {', broken.id);
    corrupt.run(' {', foreign.id);
    const row = db.$client.prepare('SELECT * FROM monitor_events WHERE id = ?');
    const malformed = row.get(broken.id);
    const projection = db.$client.prepare(
      'SELECT * FROM session_event_state WHERE session_id = ? AND event_id = ?',
    );
    const before = projection.get(session.id, broken.id);
    const now = new Date(start.getTime() + 30_000);
    vi.setSystemTime(now);

    const [diagnosis, claim] = await Promise.allSettled([
      runtime.doctorReport({ monitorsDir, workspacePath, now }),
      Promise.resolve().then(() =>
        runtime.claimDelivery(session.id, 'turn-interruptible', 1),
      ),
    ]);
    expect({ diagnosis, claim }).toMatchObject({
      diagnosis: {
        status: 'fulfilled',
        value: {
          eventTagErrors: [
            {
              eventId: broken.id,
              monitorId: 'broken',
              workspacePath,
              error: expect.stringContaining(broken.id),
            },
          ],
          monitors: expect.arrayContaining([
            expect.objectContaining({
              id: 'healthy',
              lastEventAt: healthy.createdAt,
            }),
          ]),
        },
      },
      claim: {
        status: 'fulfilled',
        value: {
          events: [{ eventId: healthy.id, title: 'Valid sibling' }],
        },
      },
    });
    expect(projection.get(session.id, healthy.id)).toMatchObject({
      first_notified_at: now.getTime() / 1000,
    });
    expect(row.get(broken.id)).toEqual(malformed);
    expect(projection.get(session.id, broken.id)).toEqual(before);
  } finally {
    db.$client.close();
    vi.useRealTimers();
  }
});

it('matches event tags by exact array membership and keeps the legacy empty default', () => {
  const db = createDb(':memory:');
  const store = new RuntimeStore(db);
  try {
    const insert = db.$client.prepare(`
      INSERT INTO monitor_events (id, monitor_id, source_name, urgency, title, tags, created_at)
      VALUES (?, 'tagged', 'fixture', 'normal', 'Event', ?, 1)
    `);
    insert.run('json-string', '"alpha"');
    insert.run('json-array', '["alpha"]');
    expect(store.listEvents({ tags: ['alp'] })).toEqual([]);
    expect(store.listEvents({ tags: ['alpha'] }).map(({ id }) => id)).toEqual([
      'json-array',
    ]);
    insert.run('json-object', '{"alpha":true}');
    insert.run('mixed-array', '["alpha",42]');
    expect(store.listEvents({ tags: ['alpha'] }).map(({ id }) => id)).toEqual([
      'json-array',
    ]);
    expect(store.listEvents()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'mixed-array',
          tagsError: expect.stringMatching(/tags.*mixed-array/u),
        }),
        expect.objectContaining({ id: 'json-array', tags: ['alpha'] }),
      ]),
    );
    expect(() => store.getEventById('mixed-array')).toThrow(
      /tags.*mixed-array/u,
    );
    db.$client
      .prepare(
        `
      INSERT INTO monitor_events (id, monitor_id, source_name, urgency, title, created_at)
      VALUES ('default-tags', 'untagged', 'fixture', 'normal', 'Event', 1)
    `,
      )
      .run();
    expect(store.listEvents({ monitorId: 'untagged' })[0]?.tags).toEqual([]);
  } finally {
    db.$client.close();
  }
});

it.each(['{', 'null', '{"pendingDebounce":{"observations":"alpha"}}'])(
  'reports malformed notify state %s with its workspace and monitor and preserves the row',
  (notifyState) => {
    const db = createDb(':memory:');
    const store = new RuntimeStore(db);
    try {
      // An upgrade leaves a batch it cannot read where it was (002 §3.2).
      db.$client.exec('DROP TRIGGER fence_monitor_state_held_insert_12');
      db.$client
        .prepare(
          `
        INSERT INTO monitor_state (id, monitor_id, workspace_path, notify_state, updated_at)
        VALUES ('broken-row', 'broken-monitor', '/fixture-workspace', ?, 1)
      `,
        )
        .run(notifyState);
      const rows = db.$client.prepare('SELECT * FROM monitor_state');
      const seeded = rows.all();
      expect(() =>
        store.getMonitorState('broken-monitor', '/fixture-workspace'),
      ).toThrow(/notify state.*broken-monitor.*\/fixture-workspace/u);
      expect(rows.all()).toEqual(seeded);
    } finally {
      db.$client.close();
    }
  },
);

it('reports a malformed notify row beside a valid held batch after reopening without changing either row', async () => {
  const workspacePath = path.join(process.env.HOME ?? '', 'persisted-json');
  const monitorsDir = path.join(workspacePath, 'monitors');
  const dbPath = path.join(workspacePath, 'state.db');
  const now = new Date('2026-11-14T12:00:00Z');
  const dueAt = '2099-11-14T13:00:00.000Z';
  const definition = `---
watch:
  type: fixture
notify:
  strategy: debounce
  settle-for: 1h
---
Inspect the change.
`;
  mkdirSync(monitorsDir, { recursive: true });
  writeFileSync(path.join(monitorsDir, 'broken.md'), definition);
  const heldFile = path.join(monitorsDir, 'held.md');
  writeFileSync(heldFile, definition);
  const parsed = parseMonitor(definition, heldFile);
  if (!parsed.ok) throw new Error(parsed.error);

  const before = createDb(dbPath);
  const rowsSql = 'SELECT * FROM monitor_state ORDER BY monitor_id';
  let seeded: unknown[];
  try {
    before.$client
      .prepare(
        `
      INSERT INTO monitor_state (id, monitor_id, workspace_path, source_state, notify_state, updated_at)
      VALUES (?, ?, ?, ?, ?, 1)
    `,
      )
      .run('broken-row', 'broken', workspacePath, '"checkpoint"', ' {');
    new RuntimeStore(before).setMonitorState('held', workspacePath, {
      sourceState: ['cursor', 4],
      notifyState: {
        pendingDebounce: {
          dueAt,
          observations: [
            {
              monitor: parsed.monitor,
              observation: { title: 'Accepted change' },
              observedAt: now,
              effectiveUrgency: 'normal',
            },
          ],
        },
      },
    });
    seeded = before.$client.prepare(rowsSql).all();
  } finally {
    before.$client.close();
  }

  const reopened = createDb(dbPath);
  const store = new RuntimeStore(reopened);
  const registry = new SourceRegistry();
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    async observe() {
      return { observations: [] };
    },
  });
  const runtime = new AgentMonitorRuntime(store, registry, []);
  const input = { monitorsDir, workspacePath, now };
  try {
    expect(await runtime.doctorReport(input)).toMatchObject({
      notifyStateErrors: [{ monitorId: 'broken', workspacePath }],
      heldNotifyWork: [
        { monitorId: 'held', strategy: 'debounce', observations: 1, dueAt },
      ],
    });
    expect(
      (await runtime.explainMonitor({ ...input, monitorId: 'broken' })).verdict,
    ).toMatchObject({
      stage: 'notify',
      status: 'failure',
      reason: expect.stringContaining(workspacePath),
    });
    expect(store.getMonitorState('held', workspacePath).sourceState).toEqual([
      'cursor',
      4,
    ]);
    expect(reopened.$client.prepare(rowsSql).all()).toEqual(seeded);
    const onError = (monitorId: string, error: Error) =>
      startupErrors.push({ monitorId, message: error.message });
    const startupErrors: { monitorId: string; message: string }[] = [];
    const watcher = await runtime.watchMonitors(monitorsDir, workspacePath, {
      onError,
    });
    await watcher.stop();
    const diagnostic = {
      monitorId: 'broken',
      message: expect.stringContaining(workspacePath),
    };
    expect(startupErrors).toEqual([diagnostic]);
    const tick = await runtime.tick(monitorsDir, workspacePath);
    expect(tick.erroredObservations).toEqual([diagnostic]);
    expect(tick.evaluatedMonitors).toEqual(['held']);
    expect(
      reopened.$client
        .prepare('SELECT * FROM monitor_state WHERE monitor_id = ?')
        .get('broken'),
    ).toEqual(seeded[0]);
  } finally {
    reopened.$client.close();
  }
});

it.each([
  ['"cursor"', 'cursor'],
  ['false', false],
  ['null', null],
])(
  'treats plugin-owned source state %s as opaque JSON',
  (sourceState, expected) => {
    const db = createDb(':memory:');
    try {
      db.$client
        .prepare(
          `
        INSERT INTO monitor_state (id, monitor_id, source_state, updated_at)
        VALUES ('source-row', 'source-monitor', ?, 1)
      `,
        )
        .run(sourceState);
      expect(
        new RuntimeStore(db).getMonitorState('source-monitor', null)
          .sourceState,
      ).toEqual(expected);
    } finally {
      db.$client.close();
    }
  },
);
