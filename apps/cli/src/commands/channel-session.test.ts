import { mkdtempSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AgentMonitorRuntime,
  claudeCodeAdapter,
  createDb,
  RuntimeStore,
  SourceRegistry,
} from '@agentmonitors/core';
import { expect, it, vi } from 'vitest';
import { callDaemon } from '../daemon-ipc.js';
import { daemonMethods } from '../daemon-methods.js';
import {
  databaseIdentity,
  readWorkspaceSession,
  recordWorkspaceSession,
} from '../workspace-daemon-record.js';
import { workspacePaths } from '../workspace-paths.js';
import { attachChannelSession } from './channel.js';

vi.mock('../daemon-ipc.js', async (original) => ({
  ...(await original<typeof import('../daemon-ipc.js')>()),
  callDaemon: vi.fn(),
}));

it('keeps the original evidence when the replacement default daemon lacks the session', async ({
  onTestFinished,
}) => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'channel-session-'));
  vi.stubEnv('XDG_DATA_HOME', path.join(workspace, 'data'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });
  const { db, dir, socket } = workspacePaths(workspace);
  mkdirSync(dir, { recursive: true });
  const request = {
    host: 'claude' as const,
    hostSessionId: 'session',
    overridden: false,
  };
  const input = claudeCodeAdapter.createSessionInput({
    hostSessionId: request.hostSessionId,
    workspacePath: workspace,
  });
  const connect = (defaultSocket: string) => {
    const client = createDb(db);
    onTestFinished(() => {
      if (client.$client.open) client.$client.close();
    });
    const runtime = new AgentMonitorRuntime(
      new RuntimeStore(client),
      new SourceRegistry(),
      [claudeCodeAdapter],
    );
    const defaultDatabase = databaseIdentity(db);
    if (!defaultDatabase) throw new Error('Missing test database identity');
    const endpoint = {
      workspacePath: workspace,
      db,
      defaultDatabase,
      defaultSocket,
      monitorsDir: path.join(workspace, '.claude', 'monitors'),
    };
    return {
      client,
      context: {
        runtime,
        endpoint,
        stop: vi.fn(),
        reapAfterMs: 0,
        observationLoop: undefined,
        codexDeliveryStatus: undefined,
      },
    };
  };
  const original = connect('original-socket');
  const session = original.context.runtime.openSession(input);
  vi.mocked(callDaemon).mockResolvedValueOnce(
    await daemonMethods['session.open'].dispatch(
      { ...input, includeEndpoint: true },
      original.context,
    ),
  );
  await expect(
    attachChannelSession(workspace, socket, request, false),
  ).resolves.toBe(session.id);
  const evidence = readWorkspaceSession(workspace, request);
  if (!evidence) throw new Error('Missing original session evidence');
  expect(evidence.endpoint).toEqual(original.context.endpoint);
  original.client.$client.close();

  renameSync(db, db + '.original');
  const replacement = connect('replacement-socket');
  const unrelated = replacement.context.runtime.openSession({
    ...input,
    hostSessionId: 'unrelated',
    hookStatePath: path.join(workspace, 'unrelated-hook-state.json'),
  });
  expect(replacement.context.endpoint.defaultDatabase).not.toBe(
    evidence.endpoint?.defaultDatabase,
  );
  expect(
    await daemonMethods.ping.dispatch(
      { includeEndpoint: true },
      replacement.context,
    ),
  ).toEqual({ ok: true });
  recordWorkspaceSession(workspace, socket, request, evidence.openedAt, false, {
    ok: true,
    endpoint: replacement.context.endpoint,
  });
  expect(readWorkspaceSession(workspace, request)).toEqual(evidence);

  const replacementRows = await daemonMethods['session.list'].dispatch(
    {
      includeEndpoint: true,
      session: { adapter: input.adapter, hostSessionId: input.hostSessionId },
    },
    replacement.context,
  );
  expect(replacementRows).toEqual([]);
  // Cover the next poll and a fresh channel process with the same durable binding.
  for (const previouslyAttached of [true, false]) {
    vi.mocked(callDaemon).mockResolvedValueOnce(replacementRows);
    await expect(
      attachChannelSession(workspace, socket, request, previouslyAttached),
    ).rejects.toThrow('Host session is missing');
    expect(callDaemon).toHaveBeenLastCalledWith(
      'session.list',
      {
        includeEndpoint: true,
        session: { adapter: input.adapter, hostSessionId: input.hostSessionId },
      },
      { socketPath: socket, timeoutMs: 500 },
    );
    expect(readWorkspaceSession(workspace, request)).toEqual(evidence);
  }
  expect(replacement.context.runtime.listSessions()).toEqual([unrelated]);
});

it('resolves normalized workspace spellings for repeated poll and acknowledgement lookups', async ({
  onTestFinished,
}) => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'channel-spelling-'));
  vi.stubEnv('XDG_DATA_HOME', path.join(workspace, 'data'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });
  const { db, dir, socket } = workspacePaths(workspace);
  mkdirSync(dir, { recursive: true });
  const client = createDb(db);
  onTestFinished(() => client.$client.close());
  const runtime = new AgentMonitorRuntime(
    new RuntimeStore(client),
    new SourceRegistry(),
    [claudeCodeAdapter],
  );
  const request = {
    host: 'claude' as const,
    hostSessionId: 'spelling',
    overridden: false,
  };
  const input = claudeCodeAdapter.createSessionInput({
    hostSessionId: request.hostSessionId,
    workspacePath: workspace + '/',
  });
  const session = runtime.openSession(input);
  const context = {
    runtime,
    stop: vi.fn(),
    reapAfterMs: 0,
    observationLoop: undefined,
    codexDeliveryStatus: undefined,
  };
  const rows = await daemonMethods['session.list'].dispatch(
    {
      includeEndpoint: true,
      session: { adapter: input.adapter, hostSessionId: input.hostSessionId },
    },
    context,
  );
  expect(rows[0]?.workspacePath).toBe(workspace + '/');
  recordWorkspaceSession(
    workspace,
    socket,
    request,
    session.createdAt.getTime(),
    false,
    session,
  );
  for (const spelling of [workspace, workspace + '/nested/..']) {
    vi.mocked(callDaemon).mockResolvedValueOnce(rows);
    await expect(
      attachChannelSession(spelling, socket, request, true),
    ).resolves.toBe(session.id);
  }
});
