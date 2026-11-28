import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDb } from '../inbox/db.js';
import { SourceRegistry } from '../observation/registry.js';
import { parseMonitor } from '../parser/parse-monitor.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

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
    expect(() => store.listEvents()).toThrow(/tags.*mixed-array/u);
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
    const insert = before.$client.prepare(`
      INSERT INTO monitor_state (id, monitor_id, workspace_path, source_state, notify_state, updated_at)
      VALUES (?, ?, ?, ?, ?, 1)
    `);
    insert.run('broken-row', 'broken', workspacePath, '"checkpoint"', ' {');
    insert.run(
      'held-row',
      'held',
      workspacePath,
      '["cursor",4]',
      JSON.stringify(
        {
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
        null,
        2,
      ),
    );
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
