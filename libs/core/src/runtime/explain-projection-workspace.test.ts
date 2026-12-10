import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

const monitorId = 'shared-monitor';
const foreignChange = 'foreign workspace snapshot change';

function fixture(db: ReturnType<typeof createDb>) {
  const root = mkdtempSync(path.join(tmpdir(), 'projection-workspace-'));
  const workspacePath = path.join(root, 'a');
  const foreignWorkspace = path.join(root, 'b');
  const monitorsDir = path.join(workspacePath, 'monitors');
  for (const workspace of [workspacePath, foreignWorkspace]) {
    const monitorDir = path.join(workspace, 'monitors', monitorId);
    mkdirSync(monitorDir, { recursive: true });
    writeFileSync(
      path.join(monitorDir, 'MONITOR.md'),
      "---\nwatch:\n  type: fixture\n  interval: '1s'\n---\nInspect the change.\n",
    );
  }

  const store = new RuntimeStore(db);
  const registry = new SourceRegistry();
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    observe: () => Promise.resolve({ observations: [] }),
  });
  const runtime = new AgentMonitorRuntime(store, registry);
  const localSession = store.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: 'local-lead',
      workspacePath,
    }),
  );
  const globalSession = store.openSession(
    claudeCodeAdapter.createSessionInput({ hostSessionId: 'global-lead' }),
  );

  const now = new Date();
  function insert(eventWorkspace: string | null, snapshotText: string) {
    return store.insertEvent(
      {
        monitorId,
        workspacePath: eventWorkspace,
        sourceName: 'fixture',
        urgency: 'high',
        title: 'Fixture event',
        body: '',
        summary: '',
        payload: {},
        snapshotMetadata: {},
        snapshotText,
        diffText: null,
        objectKey: 'shared-object',
        baselineStrategy: null,
        tags: ['fixture'],
        queryScope: {},
        createdAt: now,
      },
      { previousContent: 'before' },
    );
  }
  const local = insert(workspacePath, 'local change');
  const foreign = insert(foreignWorkspace, foreignChange);
  const global = insert(null, 'workspace-agnostic change');

  return {
    input: { workspacePath, monitorsDir, now },
    runtime,
    store,
    localSession,
    globalSession,
    local,
    foreign,
    global,
    foreignWorkspace,
  };
}

it('explain includes exactly the local and workspace-agnostic projections and excludes the foreign ID and diff', async ({
  onTestFinished,
}) => {
  const db = createDb(':memory:');
  onTestFinished(() => {
    db.$client.close();
  });
  const f = fixture(db);
  expect(
    f.store
      .perRecipientDiffsForAllSessions([f.globalSession.id], f.foreign.id)
      .get(f.globalSession.id),
  ).toContain(foreignChange);
  const before = db.$client.serialize();

  const report = await f.runtime.explainMonitor({ ...f.input, monitorId });

  expect(report.stages).toContainEqual(
    expect.objectContaining({ id: 'definition', status: 'ok' }),
  );
  expect(report.events.map(({ id }) => id)).toEqual([f.global.id, f.local.id]);
  expect(report.projections).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        eventId: f.local.id,
        sessionId: f.localSession.id,
        diffText: expect.stringContaining('local change'),
      }),
      expect.objectContaining({
        eventId: f.local.id,
        sessionId: f.globalSession.id,
        diffText: expect.stringContaining('local change'),
      }),
      expect.objectContaining({
        eventId: f.global.id,
        sessionId: f.globalSession.id,
        diffText: expect.stringContaining('workspace-agnostic change'),
      }),
    ]),
  );
  expect(report.projections).toHaveLength(3);
  const output = JSON.stringify(report);
  expect(output).not.toContain(f.foreign.id);
  expect(output).not.toContain(foreignChange);
  expect(db.$client.serialize().equals(before)).toBe(true);
});

it('doctor counts only the three in-scope unread projections', async ({
  onTestFinished,
}) => {
  const db = createDb(':memory:');
  onTestFinished(() => {
    db.$client.close();
  });
  const f = fixture(db);
  const before = db.$client.serialize();

  const report = await f.runtime.doctorReport(f.input);

  expect(report.monitors).toMatchObject([
    {
      id: monitorId,
      valid: true,
      delivery: { unread: 3, claimed: 0, acknowledged: 0 },
    },
  ]);
  expect(db.$client.serialize().equals(before)).toBe(true);
});

it('the scoped query excludes a retained projection when its recipient moves to another workspace', ({
  onTestFinished,
}) => {
  const db = createDb(':memory:');
  onTestFinished(() => {
    db.$client.close();
  });
  const f = fixture(db);
  f.store.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: f.localSession.hostSessionId,
      workspacePath: f.foreignWorkspace,
    }),
  );

  expect(f.store.listDeliveryProjectionsForMonitor(monitorId)).toContainEqual(
    expect.objectContaining({
      eventId: f.local.id,
      sessionId: f.localSession.id,
      workspacePath: f.foreignWorkspace,
    }),
  );
  const scoped = f.store.listDeliveryProjectionsForMonitor(
    monitorId,
    f.input.workspacePath,
  );
  expect(scoped).toMatchObject([
    { eventId: f.global.id, sessionId: f.globalSession.id },
    { eventId: f.local.id, sessionId: f.globalSession.id },
  ]);
});
