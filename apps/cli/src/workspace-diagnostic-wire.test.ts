/** The wire confirms requested scope without changing legacy unscoped replies. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AgentMonitorRuntime,
  codexAdapter,
  createDb,
  RuntimeStore,
  SourceRegistry,
} from '@agentmonitors/core';
import { expect, it, vi } from 'vitest';
import { daemonMethods } from './daemon-methods.js';
import { getCliVersion } from './cli-version.js';
import { writeCodexSessionEndMarker } from './codex-session-end-marker.js';

it('includes the serving daemon version and startup database and accepts an older reply without them', async ({
  onTestFinished,
}) => {
  const db = createDb(':memory:');
  onTestFinished(() => db.$client.close());
  const runtime = new AgentMonitorRuntime(
    new RuntimeStore(db),
    new SourceRegistry(),
    [],
  );
  const context = {
    runtime,
    dbPath: ':memory:',
    stop: vi.fn(),
    reapAfterMs: 0,
    codexDeliveryStatus: undefined,
  };
  const report = await daemonMethods['doctor.report'].dispatch(
    { monitorsDir: '/missing', workspacePath: '/workspace' },
    context,
  );
  expect(report.daemonVersion).toBe(getCliVersion());
  expect(report.daemonDataRoot).toBeTruthy();
  expect(report.daemonBinary).toBeTruthy();
  expect(report.daemonDbPath).toBe(':memory:');
  const wire = JSON.parse(JSON.stringify(report));
  expect(daemonMethods['doctor.report'].decode(wire).daemonDbPath).toBe(
    ':memory:',
  );
  expect(daemonMethods['doctor.report'].decode(wire).daemonVersion).toBe(
    getCliVersion(),
  );
  delete wire.daemonVersion;
  delete wire.daemonDbPath;
  expect(
    daemonMethods['doctor.report'].decode(wire).daemonDbPath,
  ).toBeUndefined();
  expect(
    daemonMethods['doctor.report'].decode(wire).daemonVersion,
  ).toBeUndefined();
});

it('preserves workspace, binding and projection on a reopen with a legacy empty workspace', async ({
  onTestFinished,
}) => {
  const workspacePath = mkdtempSync(path.join(tmpdir(), 'am-reopen-'));
  const db = createDb(':memory:');
  onTestFinished(() => {
    db.$client.close();
    rmSync(workspacePath, { force: true, recursive: true });
  });
  const store = new RuntimeStore(db);
  const runtime = new AgentMonitorRuntime(store, new SourceRegistry(), [
    codexAdapter,
  ]);
  const context = {
    runtime,
    stop: vi.fn(),
    reapAfterMs: 0,
    codexDeliveryStatus: undefined,
  };
  const params = {
    adapter: 'codex',
    hostSessionId: 'lead',
    agentIdentity: 'codex',
    role: 'lead',
    hookStatePath: path.join(workspacePath, 'hook-state.json'),
  };
  const lead = await daemonMethods['session.open'].dispatch(
    { ...params, workspacePath },
    context,
  );
  const binding = {
    controlSocketPath: path.join(workspacePath, 'control.sock'),
    threadId: 'lead',
  };
  expect(
    runtime.setSessionTransportBinding(lead.id, workspacePath, binding),
  ).toBe(true);

  const reopened = await daemonMethods['session.open'].dispatch(
    { ...params, workspacePath: '' },
    context,
  );
  const event = store.insertEvent({
    workspacePath,
    monitorId: 'monitor',
    sourceName: 'schedule',
    urgency: 'normal',
    title: 'Change',
    summary: '',
    body: '',
    payload: {},
    snapshotMetadata: {},
    snapshotText: null,
    diffText: null,
    queryScope: {},
    tags: [],
    createdAt: new Date(),
  });
  expect.soft(reopened.workspacePath).toBe(workspacePath);
  expect.soft(reopened.transportBinding).toEqual(binding);
  expect(
    runtime.listEvents({ sessionId: lead.id, unreadOnly: true }),
  ).toMatchObject([{ id: event.id }]);
});

it('refuses a delayed attachment and only a newer SessionStart reopens the row', async ({
  onTestFinished,
}) => {
  const workspacePath = mkdtempSync(path.join(tmpdir(), 'am-ended-'));
  const db = createDb(':memory:');
  onTestFinished(() => {
    db.$client.close();
    rmSync(workspacePath, { force: true, recursive: true });
  });
  const runtime = new AgentMonitorRuntime(
    new RuntimeStore(db),
    new SourceRegistry(),
    [codexAdapter],
  );
  const context = {
    runtime,
    stop: vi.fn(),
    reapAfterMs: 0,
    observationLoop: undefined,
    codexDeliveryStatus: undefined,
  };
  const params = codexAdapter.createSessionInput({
    hostSessionId: 'lead',
    workspacePath,
  });
  const open = daemonMethods['session.open'].dispatch;
  const session = await open({ ...params, startedAt: 10 }, context);
  const delayedAttachment = { ...params, includeEndpoint: true };
  writeCodexSessionEndMarker(workspacePath, params.hostSessionId, 20);
  await daemonMethods['session.close'].dispatch(
    { sessionId: session.id },
    context,
  );

  expect(() => open(delayedAttachment, context)).toThrow('explicitly ended');
  expect(() => open({ ...params, startedAt: 15 }, context)).toThrow(
    'explicitly ended',
  );
  expect(runtime.listSessions()).toMatchObject([
    { id: session.id, status: 'dormant' },
  ]);

  expect(await open({ ...params, startedAt: 21 }, context)).toMatchObject({
    id: session.id,
    status: 'active',
  });
});

it.each([
  ['hook.diagnose', { sessionId: 's', lifecycle: 'turn-idle' }],
  ['monitor.explain', { monitorId: 'm', monitorsDir: '/a/monitors' }],
  ['doctor.report', { monitorsDir: '/a/monitors' }],
] as const)('rejects an empty workspace on %s', (method, params) => {
  expect(
    daemonMethods[method].params.safeParse({ ...params, workspacePath: '' })
      .success,
  ).toBe(false);
});

it('preserves producer scope on preview events and leaves legacy scope unknown', () => {
  const summary = {
    eventId: 'e',
    monitorId: 'm',
    title: 'Change',
    summary: 'Observed change',
    urgency: 'high',
    createdAt: '2026-01-01T00:00:00.000Z',
    body: '',
  };
  const events = [
    { ...summary, workspacePath: '/a' },
    { ...summary, workspacePath: null },
    summary,
  ];
  expect(daemonMethods['hook.preview'].decode(events)).toEqual(events);
});

it('echoes applied scope only for a scoped request', async () => {
  const diagnosis = {
    sessionId: 's',
    lifecycle: 'turn-idle',
    unreadCounts: { high: 0, normal: 0, low: 0, total: 0 },
    holds: [],
  };
  const runtime = { diagnoseHookDelivery: vi.fn(() => diagnosis) };
  const context = { runtime } as unknown as Parameters<
    (typeof daemonMethods)['hook.diagnose']['dispatch']
  >[1];
  const legacy = await daemonMethods['hook.diagnose'].dispatch(
    { sessionId: 's', lifecycle: 'turn-idle' },
    context,
  );
  expect(legacy).toEqual(diagnosis);
  const scoped = await daemonMethods['hook.diagnose'].dispatch(
    { sessionId: 's', lifecycle: 'turn-idle', workspacePath: '/a' },
    context,
  );
  expect(scoped).toEqual({ ...diagnosis, workspacePath: '/a' });
  expect(daemonMethods['hook.diagnose'].decode(scoped)).toMatchObject({
    workspacePath: '/a',
  });
  expect(daemonMethods['hook.diagnose'].decode(legacy)).not.toHaveProperty(
    'workspacePath',
  );
  expect(runtime.diagnoseHookDelivery).toHaveBeenLastCalledWith(
    's',
    'turn-idle',
    '/a',
  );
});

it('confirms the workspace on explain replies', async () => {
  const runtime = {
    explainMonitor: vi.fn().mockResolvedValue({ monitorId: 'm' }),
  };
  const context = { runtime } as unknown as Parameters<
    (typeof daemonMethods)['monitor.explain']['dispatch']
  >[1];
  const params = {
    monitorId: 'm',
    monitorsDir: '/a/monitors',
    workspacePath: '/a',
  };
  expect(
    await daemonMethods['monitor.explain'].dispatch(params, context),
  ).toEqual({ monitorId: 'm', workspacePath: '/a' });
});
