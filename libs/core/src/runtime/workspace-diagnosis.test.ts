/** Workspace reports must not borrow another workspace's session work. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

it('keeps a foreign high settle hold out of workspace counts while retaining the session-wide blocker', ({
  onTestFinished,
}) => {
  const root = mkdtempSync(path.join(tmpdir(), 'workspace-blocker-'));
  const db = createDb(path.join(root, 'state.db'));
  onTestFinished(() => {
    db.$client.close();
    rmSync(root, { recursive: true, force: true });
  });
  const store = new RuntimeStore(db);
  const runtime = new AgentMonitorRuntime(store, new SourceRegistry(), [
    claudeCodeAdapter,
  ]);
  const session = store.openSession(
    claudeCodeAdapter.createSessionInput({ hostSessionId: 'shared-blocker' }),
  );
  const insert = (workspacePath: string, urgency: 'normal' | 'high') =>
    store.insertEvent({
      workspacePath,
      monitorId: 'monitor',
      sourceName: 'fixture',
      urgency,
      title: 'change',
      body: '',
      summary: '',
      payload: {},
      snapshotMetadata: {},
      snapshotText: null,
      diffText: null,
      objectKey: null,
      baselineStrategy: null,
      tags: [],
      queryScope: {},
      createdAt: new Date(),
    });
  const a = path.join(root, 'a');
  insert(a, 'normal');
  insert(path.join(root, 'b'), 'high');
  const local = runtime.diagnoseHookDelivery(
    session.id,
    'turn-interruptible',
    a,
  );
  const all = runtime.diagnoseHookDelivery(session.id, 'turn-interruptible');
  expect(local.unreadCounts).toMatchObject({ normal: 1, high: 0 });
  expect(local.holds).toEqual([]);
  expect(all.holds).toContainEqual(
    expect.objectContaining({ urgency: 'normal', reason: 'settle-window' }),
  );
  expect(runtime.claimDelivery(session.id, 'turn-interruptible')).toBeNull();
});

it('scopes explain and hook counts for a shared session while retaining global events after restart', async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(path.join(tmpdir(), 'workspace-diagnosis-'));
  const dbPath = path.join(root, 'state.db');
  const workspaceA = path.join(root, 'a');
  const workspaceB = path.join(root, 'b');
  const workspaces = [workspaceA, workspaceB];
  for (const workspace of workspaces) {
    const dir = path.join(workspace, 'monitors', 'shared');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'MONITOR.md'),
      "---\nwatch:\n  type: fixture\n  interval: '1s'\n---\nInspect.\n",
    );
  }
  const registry = new SourceRegistry();
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    observe: () => Promise.resolve({ observations: [] }),
  });
  let db = createDb(dbPath);
  onTestFinished(() => {
    db.$client.close();
    rmSync(root, { recursive: true, force: true });
  });
  let store = new RuntimeStore(db);
  let runtime = new AgentMonitorRuntime(store, registry, [claudeCodeAdapter]);
  const session = store.openSession(
    claudeCodeAdapter.createSessionInput({ hostSessionId: 'shared' }),
  );
  const insert = (workspacePath: string | null, urgency: 'normal' | 'low') =>
    store.insertEvent({
      workspacePath,
      monitorId: 'shared',
      sourceName: 'fixture',
      urgency,
      title: 'change',
      body: '',
      summary: '',
      payload: {},
      snapshotMetadata: {},
      snapshotText: null,
      diffText: null,
      objectKey: null,
      baselineStrategy: null,
      tags: [],
      queryScope: {},
      createdAt: new Date(),
    });
  const a = insert(workspaceA, 'normal');
  const b = insert(workspaceB, 'low');
  const global = insert(null, 'normal');
  runtime.claimDelivery(session.id, 'turn-interruptible');
  runtime.claimDelivery(session.id, 'turn-idle');
  db.$client.close();
  db = createDb(dbPath);
  store = new RuntimeStore(db);
  runtime = new AgentMonitorRuntime(store, registry, [claudeCodeAdapter]);
  for (const [index, workspace] of workspaces.entries()) {
    const report = await runtime.explainMonitor({
      workspacePath: workspace,
      monitorsDir: path.join(workspace, 'monitors'),
      monitorId: 'shared',
    });
    const delivery = report.stages.find((stage) => stage.id === 'delivery');
    const findings = delivery?.details?.['reminderSuppression'] as {
      urgency: string;
      unreadCount: number;
    }[];
    expect
      .soft(findings.map(({ urgency, unreadCount }) => [urgency, unreadCount]))
      .toEqual(
        index === 0
          ? [['normal', 2]]
          : [
              ['normal', 1],
              ['low', 1],
            ],
      );
    const normal = runtime.diagnoseHookDelivery(
      session.id,
      'turn-interruptible',
      workspace,
    );
    expect
      .soft(normal.unreadCounts)
      .toEqual(
        index === 0
          ? { normal: 2, low: 0, high: 0, total: 2 }
          : { normal: 1, low: 1, high: 0, total: 2 },
      );
    expect
      .soft(normal.holds[0]?.claimedEventIds)
      .toEqual(index === 0 ? [a.id, global.id] : [global.id]);
    const low = runtime.diagnoseHookDelivery(
      session.id,
      'turn-idle',
      workspace,
    );
    expect
      .soft(low.holds.flatMap((hold) => hold.claimedEventIds ?? []))
      .toEqual(index === 0 ? [] : [b.id]);
  }
});
