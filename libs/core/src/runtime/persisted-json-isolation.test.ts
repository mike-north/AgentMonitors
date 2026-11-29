import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { createDb } from '../inbox/db.js';
import { SourceRegistry } from '../observation/registry.js';
import type { JsonSchema } from '../observation/types.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';
import type { EventQuery, MonitorEventRecord } from './types.js';

const baseline = new Date('2026-11-14T12:00:00Z');
const now = new Date(baseline.getTime() + 60_000);
const connections: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  for (const db of connections.splice(0)) db.$client.close();
  vi.useRealTimers();
});

function fixture() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(baseline);
  const workspacePath = path.join(process.env.HOME ?? '', 'json-isolation');
  const monitorsDir = path.join(workspacePath, 'monitors');
  const db = createDb(':memory:');
  connections.push(db);
  const store = new RuntimeStore(db);
  const registry = new SourceRegistry();
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    async observe() {
      return { observations: [{ title: 'Fixture observation' }] };
    },
    async *watch() {
      yield { observations: [] };
    },
  });
  const runtime = new AgentMonitorRuntime(store, registry);
  const session = runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: 'owner',
      workspacePath,
    }),
  );
  mkdirSync(monitorsDir, { recursive: true });
  function monitor(id: string, source = 'fixture') {
    writeFileSync(
      path.join(monitorsDir, `${id}.md`),
      `---\nwatch:\n  type: ${source}\n---\nInspect.\n`,
    );
  }
  function insert(
    overrides: Partial<Omit<MonitorEventRecord, 'id'>> = {},
    previousContent?: string,
  ) {
    return store.insertEvent(
      {
        monitorId: 'history',
        workspacePath,
        sourceName: 'fixture',
        urgency: 'high',
        title: 'Fixture event',
        body: '',
        summary: '',
        payload: {},
        snapshotMetadata: {},
        snapshotText: null,
        diffText: null,
        objectKey: null,
        baselineStrategy: null,
        tags: ['alpha'],
        queryScope: { branch: 'main' },
        createdAt: baseline,
        ...overrides,
      },
      previousContent === undefined ? undefined : { previousContent },
    );
  }
  function corruptTags(eventId: string) {
    db.$client
      .prepare('UPDATE monitor_events SET tags = ? WHERE id = ?')
      .run(' {', eventId);
  }
  const eventRow = db.$client.prepare(
    'SELECT * FROM monitor_events WHERE id = ?',
  );
  const projection = db.$client.prepare(
    'SELECT * FROM session_event_state WHERE session_id = ? AND event_id = ?',
  );
  return {
    db,
    store,
    registry,
    runtime,
    session,
    monitor,
    insert,
    corruptTags,
    eventRow,
    projection,
    workspacePath,
    monitorsDir,
  };
}

it('bulk-acknowledges malformed and healthy unread events while preserving reserved projections', () => {
  const f = fixture();
  const leased = f.insert();
  vi.setSystemTime(now);
  const reservation = f.runtime.reserveDelivery(
    f.session.id,
    'turn-interruptible',
  );
  expect(reservation?.claim.events.map(({ eventId }) => eventId)).toEqual([
    leased.id,
  ]);
  const broken = f.insert();
  const healthy = f.insert();
  f.corruptTags(broken.id);
  const before = f.eventRow.get(broken.id);

  f.runtime.acknowledgeSession(f.session.id);

  expect(f.projection.get(f.session.id, broken.id)).toMatchObject({
    acknowledged_at: now.getTime() / 1000,
  });
  expect(f.projection.get(f.session.id, healthy.id)).toMatchObject({
    acknowledged_at: now.getTime() / 1000,
  });
  expect(f.projection.get(f.session.id, leased.id)).toMatchObject({
    acknowledged_at: null,
  });
  expect(f.eventRow.get(broken.id)).toEqual(before);
});

it.each(['scope', 'recipient scope', 'recipient baseline'] as const)(
  'returns healthy event history after the %s predicate excludes a malformed row',
  (kind) => {
    const f = fixture();
    const broken = f.insert({
      queryScope: { branch: 'topic' },
      createdAt: new Date(baseline.getTime() - 1000),
    });
    const healthy = f.insert();
    f.corruptTags(broken.id);
    const before = f.eventRow.get(broken.id);
    const query: EventQuery =
      kind === 'scope'
        ? { scope: { branch: 'main' } }
        : kind === 'recipient scope'
          ? { sessionId: f.session.id, scope: { branch: 'main' } }
          : { sessionId: f.session.id, sinceBaseline: true };
    expect(f.projection.get(f.session.id, broken.id)).toBeDefined();
    expect(f.runtime.listEvents(query).map(({ id }) => id)).toEqual([
      healthy.id,
    ]);
    expect(f.eventRow.get(broken.id)).toEqual(before);
  },
);

it('reports an included malformed tags cell on its event alongside healthy history', () => {
  const f = fixture();
  const healthy = f.insert();
  const broken = f.insert();
  f.corruptTags(broken.id);
  const before = f.eventRow.get(broken.id);
  expect(f.runtime.listEvents({ sessionId: f.session.id })).toMatchObject([
    { id: broken.id, tagsError: expect.stringContaining(broken.id) },
    { id: healthy.id, tags: ['alpha'] },
  ]);
  expect(f.eventRow.get(broken.id)).toEqual(before);
});

it('commits the rendered net endpoint and suppresses its sibling if tags are damaged after reservation', () => {
  const f = fixture();
  const older = f.insert({
    baselineStrategy: 'net',
    snapshotText: 'v1',
    objectKey: 'same',
  });
  const endpoint = f.insert({
    baselineStrategy: 'net',
    snapshotText: 'v2',
    objectKey: 'same',
  });
  vi.setSystemTime(now);
  const reservation = f.runtime.reserveDelivery(
    f.session.id,
    'turn-interruptible',
  );
  expect(reservation?.claim.events.map(({ eventId }) => eventId)).toEqual([
    endpoint.id,
  ]);
  if (!reservation) throw new Error('Missing reservation');
  f.corruptTags(endpoint.id);
  const before = f.eventRow.get(endpoint.id);

  expect(f.runtime.commitDelivery(reservation.reservationId)).toEqual(
    reservation.claim,
  );
  expect(f.projection.get(f.session.id, older.id)).toMatchObject({
    net_suppressed_at: now.getTime() / 1000,
  });
  expect(f.projection.get(f.session.id, endpoint.id)).toMatchObject({
    first_notified_at: now.getTime() / 1000,
  });
  expect(f.eventRow.get(endpoint.id)).toEqual(before);
});

it.each(['notify state', 'event tags'] as const)(
  'keeps persisted explain history and projections alongside malformed %s',
  async (kind) => {
    const f = fixture();
    f.monitor('history');
    const event = f.insert();
    const sibling = f.insert();
    f.store.recordObservationHistory({
      monitorId: 'history',
      workspacePath: f.workspacePath,
      sourceName: 'fixture',
      result: 'triggered',
      observationData: { observed: 2, emitted: 2 },
    });
    if (kind === 'notify state') {
      f.db.$client
        .prepare(
          `INSERT INTO monitor_state (id, monitor_id, workspace_path, notify_state, updated_at)
        VALUES ('broken', 'history', ?, ' {', 1)`,
        )
        .run(f.workspacePath);
    } else {
      f.corruptTags(event.id);
    }
    const before = f.db.$client.serialize();

    const report = await f.runtime.explainMonitor({
      monitorId: 'history',
      workspacePath: f.workspacePath,
      monitorsDir: f.monitorsDir,
      now,
    });
    expect(report.events.map(({ id }) => id)).toEqual([sibling.id, event.id]);
    expect(report.observations.map(({ result }) => result)).toEqual([
      'triggered',
    ]);
    expect(report.projections.map(({ eventId }) => eventId)).toEqual(
      expect.arrayContaining([sibling.id, event.id]),
    );
    expect(report.stages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: kind === 'notify state' ? 'notify' : 'materialization',
          status: 'failure',
          reason: expect.stringContaining(
            kind === 'notify state' ? f.workspacePath : event.id,
          ),
        }),
      ]),
    );
    expect(f.db.$client.serialize()).toEqual(before);
  },
);

it.each([
  'missing definition with malformed notify state',
  'valid definition',
] as const)(
  'scopes explain projection diffs to the event workspace for a %s',
  async (definition) => {
    const f = fixture();
    const globalSession = f.runtime.openSession(
      claudeCodeAdapter.createSessionInput({ hostSessionId: 'global-lead' }),
    );
    if (definition === 'valid definition') {
      f.monitor('history');
    } else {
      f.db.$client
        .prepare(
          `INSERT INTO monitor_state (id, monitor_id, workspace_path, notify_state, updated_at)
        VALUES ('broken', 'history', ?, ' {', 1)`,
        )
        .run(f.workspacePath);
    }

    const local = f.insert(
      { objectKey: 'shared', snapshotText: 'local change' },
      'before',
    );
    const foreign = f.insert(
      {
        workspacePath: `${f.workspacePath}-foreign`,
        objectKey: 'shared',
        snapshotText: 'foreign change',
      },
      'before',
    );
    const global = f.insert(
      {
        workspacePath: null,
        objectKey: 'shared',
        snapshotText: 'global change',
      },
      'before',
    );
    expect(f.projection.get(globalSession.id, foreign.id)).toMatchObject({
      diff_text: expect.stringContaining('foreign change'),
    });
    const before = f.db.$client.serialize();

    const report = await f.runtime.explainMonitor({
      monitorId: 'history',
      workspacePath: f.workspacePath,
      monitorsDir: f.monitorsDir,
      now,
    });

    expect(report.stages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'definition',
          status: definition === 'valid definition' ? 'ok' : 'failure',
        }),
      ]),
    );
    if (definition !== 'valid definition') {
      expect(report.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'notify',
            status: 'failure',
            reason: expect.stringContaining(f.workspacePath),
          }),
        ]),
      );
    }
    expect(report.events.map(({ id }) => id)).toEqual([global.id, local.id]);
    expect(report.projections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventId: local.id,
          sessionId: f.session.id,
          diffText: expect.stringContaining('local change'),
        }),
        expect.objectContaining({
          eventId: local.id,
          sessionId: globalSession.id,
          diffText: expect.stringContaining('local change'),
        }),
        expect.objectContaining({
          eventId: global.id,
          sessionId: globalSession.id,
          diffText: expect.stringContaining('global change'),
        }),
      ]),
    );
    expect(report.projections.map(({ eventId }) => eventId).sort()).toEqual(
      [global.id, local.id, local.id].sort(),
    );
    expect(f.db.$client.serialize()).toEqual(before);
  },
);

it.each(['tick', 'watch startup'] as const)(
  'isolates a notify row that becomes corrupt after the workspace scan during %s',
  async (kind) => {
    const f = fixture();
    f.monitor('a-broken', 'broken-fixture');
    f.monitor('z-healthy');
    f.registry.register({
      name: 'broken-fixture',
      // The initial state scan sees no row. The first source preflight makes
      // the later checked read see a damaged cell, as a peer writer could.
      get scopeSchema(): JsonSchema {
        f.db.$client
          .prepare(
            `INSERT INTO monitor_state (id, monitor_id, workspace_path, notify_state, updated_at)
          VALUES ('broken', 'a-broken', ?, ' {', 1)`,
          )
          .run(f.workspacePath);
        return { type: 'object', required: ['token'] };
      },
      async observe() {
        throw new Error('Invalid scope cannot observe');
      },
      async *watch() {
        yield { observations: [] };
      },
    });
    const diagnostic = {
      monitorId: 'a-broken',
      message: expect.stringContaining(f.workspacePath),
    };
    if (kind === 'tick') {
      const tick = await f.runtime.tick(f.monitorsDir, f.workspacePath);
      expect(tick.evaluatedMonitors).toEqual(['z-healthy']);
      expect(tick.erroredObservations).toEqual([diagnostic]);
    } else {
      const errors: { monitorId: string; message: string }[] = [];
      const handle = await f.runtime.watchMonitors(
        f.monitorsDir,
        f.workspacePath,
        {
          onError: (monitorId, error) =>
            errors.push({ monitorId, message: error.message }),
        },
      );
      try {
        expect(handle.monitorIds).toEqual(['z-healthy']);
        expect(errors).toEqual([diagnostic]);
      } finally {
        await handle.stop();
      }
    }
    expect(
      f.db.$client
        .prepare('SELECT notify_state FROM monitor_state WHERE id = ?')
        .pluck()
        .get('broken'),
    ).toBe(' {');
  },
);
