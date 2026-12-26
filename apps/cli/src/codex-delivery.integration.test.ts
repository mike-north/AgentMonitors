/** Codex wire acceptance against the real runtime and its shared hook lease. */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AgentMonitorRuntime,
  RuntimeStore,
  SourceRegistry,
  codexAdapter,
  claudeCodeAdapter,
  createDb,
} from '@agentmonitors/core';
import type { Urgency } from '@agentmonitors/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { doctorTestEnv } from './doctor-environment.test-support.js';

vi.mock('./doctor-environment.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./doctor-environment.js')>();
  return {
    ...original,
    environmentSystem: {
      ...original.environmentSystem,
      lookup: () => undefined,
      readFile: () => '#!/usr/bin/env node\n',
      realpath: (file: string) => file,
    },
  };
});

import { CodexControl } from './codex-control.js';
import { CodexDelivery } from './codex-delivery.js';
import { writeHostObservation } from './codex-host-mode.js';
import { checkCodexHooks } from './codex-hook-check.js';
import { doctorCommand } from './commands/doctor.js';
import { eventsCommand } from './commands/events.js';
import {
  reserveRenderAndCommitHookDelivery,
  writeAndCommitHookDelivery,
} from './commands/hook.js';
import { createDaemonServer, DaemonConnectionError } from './daemon-ipc.js';
import { doctorReportClient, listEventsClient } from './runtime-client.js';
import * as runtimeClient from './runtime-client.js';
import {
  readTransportHeartbeats,
  writeTransportHeartbeat,
} from './transport-heartbeat.js';
import { writeLocalState } from './local-state.js';
import {
  FakeCodex,
  validateCodexRequestParams,
} from './test-support/fake-codex.js';

const cleanup: (() => void | Promise<void>)[] = [];
let nextFakeSocket = 0;
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanup.splice(0).reverse()) {
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (errors.length > 0)
    throw new AggregateError(errors, 'Codex fixture teardown failed');
});

/** Execute the advertised scoped command through its actual CLI action. */
async function acknowledgeFromWire(wire: string): Promise<void> {
  const command = /`agentmonitors events ack ([^`]+)`/.exec(wire)?.[1];
  if (!command) throw new Error('Expected an acknowledgement command');
  const args = Array.from(
    command.matchAll(/'([^']*)'|([^ ]+)/g),
    (part) => part[1] ?? part[2] ?? '',
  );
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const exitCode = process.exitCode;
  try {
    await eventsCommand.parseAsync(['ack', ...args], { from: 'user' });
    expect(log).toHaveBeenCalledWith('Acknowledged 1 event.');
  } finally {
    process.exitCode = exitCode;
    log.mockRestore();
  }
}

/** Read the single text input used by the pinned steer request. */
function steerText(input: unknown): string {
  const [item] = z
    .tuple([z.object({ type: z.literal('text'), text: z.string() })])
    .parse(input);
  return item.text;
}

/** Observe a daemon loss boundary without letting its old transport settle the lease. */
function pauseSteer(point: 'before-send' | 'after-result') {
  const reached = barrier();
  const resume = barrier();
  const original = CodexControl.prototype.request;
  let paused = false;
  const spy = vi
    .spyOn(CodexControl.prototype, 'request')
    .mockImplementation(async function (
      this: CodexControl,
      method,
      params,
      deadline,
    ) {
      if (method !== 'turn/steer' || paused)
        return original.call(this, method, params, deadline);
      paused = true;
      if (point === 'before-send') {
        reached.resolve();
        await resume.promise;
        return original.call(this, method, params, deadline);
      }
      try {
        return await original.call(this, method, params, deadline);
      } finally {
        reached.resolve();
        await resume.promise;
      }
    });
  cleanup.push(() => {
    resume.resolve();
    spy.mockRestore();
  });
  return { reached: reached.promise, resume: resume.resolve };
}

/** A one-shot gate gives the fixture exact request ordering without polling sleeps. */
function barrier() {
  let resolve: () => void = () => {
    throw new Error('Test gate was not initialized');
  };
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

/** Use short, distinct names in the test-owned root, where "c" is XDG config. */
function fakeSocketPath(root: string): string {
  return join(root, `x${String(nextFakeSocket++)}`);
}

/** Model hooks installed by the built CLI whose doctor will inspect their trust. */
function installTrustedFixtureHooks(
  workspace: string,
  codexHome: string,
): void {
  const fixtureHome = join(workspace, 'fixture-home');
  mkdirSync(fixtureHome, { recursive: true });
  const env = { ...process.env, HOME: fixtureHome };
  delete env['CODEX_HOME'];
  const result = spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, '../dist/index.cjs'),
      'init',
      '--host',
      'codex',
      '--enable-only',
    ],
    { cwd: workspace, env, encoding: 'utf8' },
  );
  if (result.status !== 0)
    throw new Error(`Built CLI init failed: ${result.stderr}`);
  const hookFile = join(workspace, '.codex', 'hooks.json');
  const installed = JSON.parse(readFileSync(hookFile, 'utf8')).hooks as Record<
    string,
    { hooks: { command: string }[] }[]
  >;
  const hashes = Object.fromEntries(
    Object.entries(installed).map(([event, groups]) => {
      const label = event.replace(
        /[A-Z]/g,
        (letter, offset: number) =>
          `${offset ? '_' : ''}${letter.toLowerCase()}`,
      );
      const identity = {
        event_name: label,
        hooks: [
          {
            async: false,
            command: groups[0]?.hooks[0]?.command,
            timeout: event === 'SessionEnd' ? 1 : 600,
            type: 'command',
          },
        ],
      };
      return [
        label,
        createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
      ];
    }),
  );
  const config = [
    `[projects.${JSON.stringify(workspace)}]`,
    'trust_level = "trusted"',
    ...Object.entries(hashes).flatMap(([event, hash]) => [
      `[hooks.state.${JSON.stringify(`${hookFile}:${event}:0:0`)}]`,
      `trusted_hash = "sha256:${hash}"`,
    ]),
  ];
  writeFileSync(join(codexHome, 'config.toml'), config.join('\n'));
}

/** Materialize workspace observations or observations scoped to one lead. */
function fixtureEmitter(store: RuntimeStore, root: string) {
  return (
    urgency: Urgency,
    key: string,
    wakeOnDelivery = false,
    age = 60_000,
    body = 'Inspect the observation.',
    recipient?: string,
  ) => {
    const monitorId = recipient ? `ephemeral:${recipient}/fixture` : 'watch';
    // Scoped observations must come from a live declaration. The store
    // deliberately discards projections from missing or reaped watches.
    if (recipient && !store.findEphemeralMonitorById(monitorId)) {
      store.insertEphemeralMonitor({
        id: monitorId,
        sessionId: recipient,
        workspacePath: root,
        sourceName: 'manual',
        scope: {},
        urgency,
        urgencyMax: urgency,
        instruction: body,
      });
    }
    return store.insertEvent(
      {
        workspacePath: root,
        monitorId,
        sourceName: 'manual',
        urgency,
        title: key,
        body,
        summary: key,
        payload: {},
        snapshotMetadata: {},
        snapshotText: null,
        diffText: null,
        objectKey: key,
        baselineStrategy: 'net',
        queryScope: {},
        tags: [],
        wakeOnDelivery,
        createdAt: new Date(Date.now() - age),
      },
      undefined,
      recipient ? { restrictToSessionId: recipient } : undefined,
    );
  };
}

/** Reopen the same SQLite state while replacing the daemon-local lease registry. */
async function fixture({
  leaseMs = 30_000,
  startupCliPathForTest,
}: { leaseMs?: number; startupCliPathForTest?: string } = {}) {
  // The isolation fixture already supplies a unique root for the test. Keep
  // the paths short enough for macOS sockaddr_un even in a nested checkout.
  const root = tmpdir();
  const socketPath = join(root, 'a');
  const controlSocketPath = fakeSocketPath(root);
  const dbPath = join(root, 'state.sqlite');
  const clients: { close(): void }[] = [];
  cleanup.push(() => {
    for (const client of clients) client.close();
  });
  const openStore = () => {
    const db = createDb(dbPath);
    // Keep the public database type opaque. Fixture teardown owns the native handle.
    clients.push((db as unknown as { $client: { close(): void } }).$client);
    return new RuntimeStore(db);
  };
  const store = openStore();
  const runtime = new AgentMonitorRuntime(
    store,
    new SourceRegistry(),
    [codexAdapter, claudeCodeAdapter],
    undefined,
    { deliveryReservationTtlMs: leaseMs },
  );
  let delivery: CodexDelivery | undefined;
  const serve = (servingRuntime: AgentMonitorRuntime) =>
    createDaemonServer({
      runtime: servingRuntime,
      socketPath,
      ...(startupCliPathForTest
        ? { startupCliPathForTest, dbPath: realpathSync(dbPath) }
        : {}),
      codexDeliveryStatus: (session) => {
        if (!delivery) throw new Error('Delivery fixture is not running');
        return delivery.status(session);
      },
    });
  let server: ReturnType<typeof serve> | undefined;
  const listen = async (servingRuntime: AgentMonitorRuntime) => {
    const next = serve(servingRuntime);
    await next.listen();
    server = next;
  };
  const stopServing = async () => {
    const current = server;
    server = undefined;
    await current?.close();
  };
  cleanup.push(stopServing);
  await listen(runtime);
  const reopen = async () => {
    await stopServing();
    const reopened = new AgentMonitorRuntime(
      openStore(),
      new SourceRegistry(),
      [codexAdapter],
    );
    await listen(reopened);
    return reopened;
  };
  const fake = new FakeCodex(controlSocketPath);
  cleanup.push(() => fake.close());
  await fake.listen();
  const open = (id = 'shared', loaded = true) => {
    if (loaded) fake.threads.set(id, { cwd: root, turnId: `turn-${id}` });
    return runtime.openSession(
      codexAdapter.createSessionInput({
        hostSessionId: id,
        workspacePath: root,
        hookStatePath: join(root, `${id}.json`),
      }),
    ).id;
  };
  const emit = fixtureEmitter(store, root);
  const transport = (options = {}, activeRuntime = runtime) => {
    const current = new CodexDelivery(activeRuntime, {
      controlSocketPath,
      daemonSocketPath: socketPath,
      workspacePath: root,
      ...options,
    });
    delivery = current;
    cleanup.push(() => current.close());
    return current;
  };
  const hook = async (
    id: string,
    lifecycle: 'turn-interruptible' | 'turn-idle' = 'turn-interruptible',
  ) => {
    const claim = await reserveRenderAndCommitHookDelivery(
      id,
      lifecycle,
      socketPath,
      'PreToolUse',
    );
    if (claim?.output) {
      let output: string | null = null;
      await writeAndCommitHookDelivery(claim, (value) => {
        output = value.hookSpecificOutput.additionalContext;
      });
      return output;
    }
    await claim?.release();
    return null;
  };
  const doctor = () =>
    doctorReportClient({ workspacePath: root, monitorsDir: root }, socketPath);
  return {
    controlSocketPath,
    dbPath,
    fake,
    root,
    open,
    emit,
    runtime,
    reopen,
    transport,
    hook,
    doctor,
    socketPath,
  };
}

describe('Codex delivery on the shared control socket', () => {
  it('stops counting a prior hook heartbeat after workspace disable while preserving push', async () => {
    const f = await fixture();
    const id = f.open('disabled', false);
    const delivery = f.transport();
    writeLocalState(f.root, { enabled: true, socket: f.socketPath });
    writeTransportHeartbeat({
      transport: 'hook',
      adapter: 'codex',
      workspacePath: f.root,
      socketPath: f.socketPath,
      hostSessionId: 'disabled',
      sessionId: id,
    });
    await delivery.poll();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    const doctor = async () => {
      await doctorCommand.parseAsync(
        [
          '--workspace',
          f.root,
          '--dir',
          f.root,
          '--socket',
          f.socketPath,
          '--format',
          'json',
        ],
        { from: 'user' },
      );
      return JSON.parse(String(log.mock.lastCall?.[0]));
    };
    try {
      expect(await doctor()).toMatchObject({
        deliverable: true,
        codexDelivery: [{ route: 'hook fallback' }],
      });
      writeLocalState(f.root, { enabled: true });
      const missingSocket = await doctor();
      expect(missingSocket).toMatchObject({
        deliverable: false,
        codexDelivery: [
          {
            route: 'nothing delivering',
            reason: expect.stringContaining('missing'),
          },
        ],
      });
      expect(missingSocket.codexDelivery[0].remediation).toContain('socket');
      writeLocalState(f.root, { enabled: true, socket: '/other/daemon.sock' });
      expect(await doctor()).toMatchObject({
        deliverable: false,
        codexDelivery: [
          {
            route: 'nothing delivering',
            reason: expect.stringContaining('different'),
          },
        ],
      });
      writeLocalState(f.root, { enabled: true, socket: f.socketPath });
      expect(await doctor()).toMatchObject({
        deliverable: true,
        codexDelivery: [{ route: 'hook fallback' }],
      });
      writeLocalState(f.root, { enabled: false, socket: f.socketPath });
      const disabled = await doctor();
      expect(disabled).toMatchObject({
        deliverable: false,
        codexDelivery: [{ route: 'nothing delivering' }],
      });
      expect(
        disabled.checks.find(
          (entry: { name: string }) => entry.name === 'delivery-verdict',
        ).status,
      ).toBe('fail');
      f.fake.threads.set('disabled', { cwd: f.root, turnId: 'turn-disabled' });
      await delivery.poll();
      expect(await doctor()).toMatchObject({
        deliverable: true,
        codexDelivery: [{ route: 'app-server push' }],
      });
    } finally {
      process.exitCode = prior;
      log.mockRestore();
    }
  });
  it('uses the final daemon report when a diagnosis connection fails as the lead closes', async () => {
    const f = await fixture();
    const id = f.open();
    const delivery = f.transport();
    await delivery.poll();
    const original = runtimeClient.diagnoseHookDeliveryClient;
    let closed = false;
    vi.spyOn(runtimeClient, 'diagnoseHookDeliveryClient').mockImplementation(
      async (...args) => {
        if (!closed) {
          closed = true;
          f.runtime.closeSession(id);
          throw new DaemonConnectionError('diagnosis connection closed');
        }
        return await original(...args);
      },
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    try {
      await doctorCommand.parseAsync(
        [
          '--workspace',
          f.root,
          '--dir',
          f.root,
          '--socket',
          f.socketPath,
          '--format',
          'json',
        ],
        { from: 'user' },
      );
      const result = JSON.parse(String(log.mock.lastCall?.[0]));
      expect(result.daemon.running).toBe(true);
      expect(result.leadSession).toBe(false);
      expect(
        result.pipelineProblems.map((entry: { code: string }) => entry.code),
      ).not.toContain('delivery-diagnosis-unavailable');
    } finally {
      process.exitCode = prior;
      log.mockRestore();
    }
  });
  it('reports binding rejection when both thread reads are rejected', async () => {
    const f = await fixture();
    const id = f.open();
    f.fake.rejectThreadRead = true;
    const delivery = f.transport();
    await delivery.poll();
    const session = f.runtime.listSessions().find((entry) => entry.id === id);
    if (!session) throw new Error('missing session');
    expect(
      f.fake.wire.filter((request) => request.method === 'thread/read'),
    ).toHaveLength(2);
    expect(delivery.status(session).reason).toContain('binding rejected');
  });
  it('does not reuse push state when the app-server disconnects during diagnosis', async () => {
    const f = await fixture();
    const id = f.open();
    const delivery = f.transport();
    await delivery.poll();
    const session = f.runtime.listSessions().find((entry) => entry.id === id);
    if (!session) throw new Error('missing session');
    expect(delivery.status(session).delivery).toBe('push available');
    const original = runtimeClient.diagnoseHookDeliveryClient;
    let closed = false;
    vi.spyOn(runtimeClient, 'diagnoseHookDeliveryClient').mockImplementation(
      async (...args) => {
        const result = await original(...args);
        if (!closed) {
          closed = true;
          await f.fake.close();
          await vi.waitFor(() =>
            expect(delivery.status(session).delivery).toBe('push unavailable'),
          );
        }
        return result;
      },
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    try {
      await doctorCommand.parseAsync(
        [
          '--workspace',
          f.root,
          '--dir',
          f.root,
          '--socket',
          f.socketPath,
          '--format',
          'json',
        ],
        { from: 'user' },
      );
      expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({
        deliverable: false,
        codexDelivery: [{ route: 'nothing delivering' }],
      });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = prior;
      log.mockRestore();
    }
  });
  it('requires a hook route when a verified Codex thread is idle', async () => {
    const f = await fixture();
    writeLocalState(f.root, { enabled: true, socket: f.socketPath });
    const id = f.open();
    f.fake.threads.set('shared', { cwd: f.root });
    const delivery = f.transport();
    await delivery.poll();
    const session = f.runtime.listSessions().find((entry) => entry.id === id);
    if (!session) throw new Error('missing session');
    expect(delivery.status(session)).toMatchObject({
      delivery: 'push available',
      turnState: 'idle',
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    try {
      await doctorCommand.parseAsync(
        [
          '--workspace',
          f.root,
          '--dir',
          f.root,
          '--socket',
          f.socketPath,
          '--format',
          'json',
        ],
        { from: 'user' },
      );
      expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({
        deliverable: false,
        codexDelivery: [
          { route: 'nothing delivering', pushScope: 'active-turn-only' },
        ],
      });
      writeTransportHeartbeat({
        transport: 'hook',
        adapter: 'codex',
        workspacePath: f.root,
        socketPath: f.socketPath,
        hostSessionId: 'shared',
        sessionId: id,
      });
      await doctorCommand.parseAsync(
        [
          '--workspace',
          f.root,
          '--dir',
          f.root,
          '--socket',
          f.socketPath,
          '--format',
          'json',
        ],
        { from: 'user' },
      );
      expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({
        deliverable: true,
        codexDelivery: [
          { route: 'hook fallback', pushScope: 'active-turn-only' },
        ],
      });
    } finally {
      process.exitCode = prior;
      log.mockRestore();
    }
  });
  it.each(['error', 'wrong-turn'] as const)(
    'revalidates after a %s steer without claiming the socket is down',
    async (failure) => {
      const f = await fixture();
      writeLocalState(f.root, { enabled: true, socket: f.socketPath });
      const id = f.open();
      f.emit('high', 'turn-race');
      f.fake.failure = failure;
      f.fake.beforeDelivery = () => {
        f.fake.threads.set('shared', { cwd: f.root });
      };
      const delivery = f.transport();
      await delivery.poll();
      const session = f.runtime.listSessions().find((entry) => entry.id === id);
      if (!session) throw new Error('missing session');
      expect(delivery.status(session)).toMatchObject({
        delivery: 'push available',
        turnState: 'idle',
      });
      // Successful revalidation has no failure reason; doctor explains the
      // idle route rather than diagnosing the endpoint as unreachable.
      expect(delivery.status(session).reason).toBeUndefined();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const prior = process.exitCode;
      try {
        await doctorCommand.parseAsync(
          [
            '--workspace',
            f.root,
            '--dir',
            f.root,
            '--socket',
            f.socketPath,
            '--format',
            'json',
          ],
          { from: 'user' },
        );
        const route = JSON.parse(String(log.mock.lastCall?.[0]))
          .codexDelivery[0];
        expect(route).toMatchObject({
          route: 'nothing delivering',
          reason: expect.stringContaining('thread is idle'),
        });
        expect(route.reason).not.toContain('socket unreachable');
      } finally {
        process.exitCode = prior;
        log.mockRestore();
      }
      expect(await f.hook(id)).toContain('turn-race');
    },
  );

  it('reports a removed endpoint immediately when the control connection closes', async () => {
    const f = await fixture();
    const id = f.open();
    const delivery = f.transport();
    await delivery.poll();
    rmSync(f.controlSocketPath, { force: true });
    await f.fake.close();
    const session = f.runtime.listSessions().find((entry) => entry.id === id);
    if (!session) throw new Error('missing session');
    await vi.waitFor(() =>
      expect(delivery.status(session).reason).toContain('no endpoint'),
    );
  });
  it('reports push, all fallback reasons, and absence through the built doctor CLI', async () => {
    const cliPath = join(import.meta.dirname, '../dist/index.cjs');
    const realEntry = realpathSync(cliPath);
    const f = await fixture({ startupCliPathForTest: cliPath });
    const id = f.open();
    writeLocalState(f.root, {
      enabled: true,
      socket: f.socketPath,
      db: f.dbPath,
    });
    // An isolated Codex home keeps HOME shared with the hook transport, so doctor
    // and the transport resolve the same data root (005 environment-mismatch).
    const codexHome = join(f.root, 'codex-home');
    mkdirSync(codexHome, { recursive: true });
    expect(checkCodexHooks(f.root, codexHome, undefined, true)).toMatchObject({
      name: 'codex-workspace-hooks',
      status: 'fail',
    });
    installTrustedFixtureHooks(f.root, codexHome);
    const childEnv = { ...process.env, CODEX_HOME: codexHome };
    const delivery = f.transport({ timeoutMs: 100 });
    const runCli = async (args: string[], input?: string) => {
      const child = spawn(process.execPath, [cliPath, ...args], {
        cwd: f.root,
        env: doctorTestEnv(childEnv, args),
      });
      child.stdin.end(input);
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', resolve);
      });
      return { stdout, code };
    };
    const doctor = (format: 'text' | 'json') =>
      runCli([
        'doctor',
        '--workspace',
        f.root,
        '--dir',
        f.root,
        '--socket',
        f.socketPath,
        '--format',
        format,
      ]);
    await delivery.poll();
    expect((await doctor('text')).stdout).toContain(
      'Codex "shared": app-server push.',
    );
    const push = await doctor('json');
    expect(JSON.parse(push.stdout)).toMatchObject({
      ok: true,
      environment: {
        binary: { resolved: realEntry },
        daemon: { binary: realEntry, db: realpathSync(f.dbPath) },
        selectedPaths: { db: f.dbPath },
      },
      deliverable: true,
      codexDelivery: [{ route: 'app-server push', degraded: false }],
      checks: expect.arrayContaining([
        expect.objectContaining({
          name: 'codex-workspace-hooks',
          status: 'pass',
        }),
      ]),
    });
    expect(push.code).toBe(0);
    f.fake.threads.delete('shared');
    await delivery.poll();
    const none = await doctor('json');
    expect(JSON.parse(none.stdout)).toMatchObject({
      deliverable: false,
      codexDelivery: [
        {
          route: 'nothing delivering',
          reason: expect.stringContaining('thread not loaded'),
        },
      ],
    });
    expect(none.code).toBe(1);
    const hook = await runCli(
      ['hook', 'deliver', '--host', 'codex'],
      JSON.stringify({
        cwd: f.root,
        session_id: 'shared',
        hook_event_name: 'UserPromptSubmit',
      }),
    );
    expect(hook.code).toBe(0);
    expect(readTransportHeartbeats()).toContainEqual(
      expect.objectContaining({ transport: 'hook', sessionId: id, cliPath }),
    );
    const fallback = await doctor('text');
    expect(fallback.stdout).toContain('hook fallback (degraded)');
    expect(fallback.stdout).toContain('thread not loaded');
    expect(fallback.code).toBe(0);
    await f.fake.close();
    rmSync(f.controlSocketPath, { force: true });
    await delivery.poll();
    expect((await doctor('text')).stdout).toContain('no endpoint');
    writeFileSync(f.controlSocketPath, 'not a socket');
    await delivery.poll();
    expect((await doctor('text')).stdout).toContain('socket unreachable');
    rmSync(f.controlSocketPath, { force: true });
    // Seven CLI spawns: 7-12s on loaded CI runners.
  }, 45000);

  it('does not let a Claude channel cover a Codex lead without a route', async () => {
    const f = await fixture();
    f.open('codex', false);
    const claude = f.runtime.openSession(
      claudeCodeAdapter.createSessionInput({
        hostSessionId: 'claude',
        workspacePath: f.root,
        hookStatePath: join(f.root, 'claude.json'),
      }),
    ).id;
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: f.root,
      socketPath: f.socketPath,
      hostSessionId: 'claude',
      sessionId: claude,
    });
    await f.transport().poll();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    try {
      await doctorCommand.parseAsync(
        [
          '--workspace',
          f.root,
          '--dir',
          f.root,
          '--socket',
          f.socketPath,
          '--format',
          'json',
        ],
        { from: 'user' },
      );
      expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({
        deliverable: false,
        codexDelivery: [{ route: 'nothing delivering' }],
      });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = prior;
      log.mockRestore();
    }
  });
  it('refreshes a verified push heartbeat and preserves its last delivery', async () => {
    const f = await fixture();
    const id = f.open();
    const delivery = f.transport();
    await delivery.poll();
    expect(readTransportHeartbeats()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          transport: 'codex',
          sessionId: id,
          hostSessionId: 'shared',
        }),
      ]),
    );
    f.emit('high', 'heartbeat');
    await delivery.poll();
    const delivered = readTransportHeartbeats().find(
      (entry) => entry.transport === 'codex' && entry.sessionId === id,
    )?.lastDeliveryAt;
    expect(delivered).toBeDefined();
    await delivery.poll();
    expect(
      readTransportHeartbeats().find(
        (entry) => entry.transport === 'codex' && entry.sessionId === id,
      )?.lastDeliveryAt,
    ).toBe(delivered);
  });
  it('rejects a loaded-list request whose limit exceeds the pinned uint32 range', () => {
    expect(
      validateCodexRequestParams('thread/loaded/list', { limit: 0xffff_ffff })
        ?.valid,
    ).toBe(true);
    expect(
      validateCodexRequestParams('thread/loaded/list', { limit: 0x1_0000_0000 })
        ?.valid,
    ).toBe(false);
  });
  it('projects fixture observations only to their declaring lead without a socket', () => {
    const root = tmpdir();
    const db = createDb(':memory:');
    cleanup.push(() => {
      (db as unknown as { $client: { close(): void } }).$client.close();
    });
    const store = new RuntimeStore(db);
    const runtime = new AgentMonitorRuntime(store, new SourceRegistry(), [
      codexAdapter,
    ]);
    const open = (hostSessionId: string) =>
      runtime.openSession(
        codexAdapter.createSessionInput({
          hostSessionId,
          workspacePath: root,
          hookStatePath: join(root, `${hostSessionId}.json`),
        }),
      ).id;
    const a = open('a');
    const b = open('b');
    const emit = fixtureEmitter(store, root);
    emit('high', 'private-a', false, 60_000, undefined, a);
    emit('high', 'private-b', false, 60_000, undefined, b);
    expect(
      runtime.previewSettledHighDelivery(a).map(({ title }) => title),
    ).toEqual(['private-a']);
    expect(
      runtime.previewSettledHighDelivery(b).map(({ title }) => title),
    ).toEqual(['private-b']);
  });

  it('allocates distinct unused fake socket paths within the macOS Unix path limit', () => {
    const root = tmpdir();
    const first = fakeSocketPath(root);
    const second = fakeSocketPath(root);
    expect(first).not.toBe(second);
    expect(existsSync(join(root, 'c'))).toBe(true);
    for (const socketPath of [first, second]) {
      expect(existsSync(socketPath)).toBe(false);
      expect(Buffer.byteLength(socketPath)).toBeLessThan(104);
    }
  });
  it('steers only settled high work with the verified turn ID and deduplicates a racing hook', async () => {
    const f = await fixture();
    const id = f.open();
    const settled = f.emit('high', 'settled');
    const fresh = f.emit('high', 'fresh', false, 0);
    const normal = f.emit('normal', 'normal');
    const low = f.emit('low', 'low');
    f.fake.beforeDelivery = async () => {
      expect(await f.hook(id)).toBeNull();
    };
    const delivery = f.transport();
    await delivery.poll();
    expect(f.fake.deliveries).toEqual([
      expect.objectContaining({
        method: 'turn/steer',
        params: expect.objectContaining({
          threadId: 'shared',
          expectedTurnId: 'turn-shared',
          input: [
            {
              type: 'text',
              text: expect.stringContaining('Monitored changes are pending.'),
            },
          ],
        }),
      }),
    ]);
    expect(JSON.stringify(f.fake.deliveries)).toContain('settled');
    expect(JSON.stringify(f.fake.deliveries)).not.toContain('fresh');
    expect(await f.hook(id)).toBeNull();
    expect(
      await listEventsClient({ sessionId: id, unreadOnly: true }, f.socketPath),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ title: 'settled' })]),
    );
    const text = steerText(f.fake.deliveries[0]?.params['input']);
    expect(text).toContain('select the event IDs you handled');
    expect(text).toContain(settled.id);
    expect(text).not.toContain(normal.id);
    await acknowledgeFromWire(text);
    expect(
      (
        await listEventsClient(
          { sessionId: id, unreadOnly: true },
          f.socketPath,
        )
      )
        .map(({ id }) => id)
        .sort(),
    ).toEqual([fresh.id, normal.id, low.id].sort());
    expect(await f.hook(id, 'turn-idle')).toContain('Monitored changes');
    vi.setSystemTime(Date.now() + 16_000);
    expect(await f.hook(id)).toContain('fresh');
    expect(f.runtime.listSessions()[0]?.transportBinding).toEqual({
      threadId: 'shared',
      controlSocketPath: f.controlSocketPath,
    });
  });

  it('releases a normal-only active reservation and skips reacquiring it during that turn', async () => {
    const f = await fixture();
    const id = f.open();
    f.emit('normal', 'normal');
    const reserve = vi.spyOn(f.runtime, 'reserveDelivery');
    const delivery = f.transport();
    await delivery.poll();
    await delivery.poll();
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(f.fake.deliveries).toEqual([]);
    expect(await f.hook(id)).toContain('Monitored changes');
    f.emit('high', 'became-ready');
    await delivery.poll();
    expect(f.fake.deliveries.map(({ method }) => method)).toEqual([
      'turn/steer',
    ]);
  });

  it.each([
    'error',
    'disconnect',
    'malformed',
    'bad-json',
    'timeout',
    'wrong-turn',
    'oversized',
  ] as const)(
    'releases on %s and leaves the hook as the only confirmed surface',
    async (failure) => {
      const f = await fixture();
      const id = f.open();
      f.emit('high', 'recoverable');
      f.fake.failure = failure;
      const malformed = failure === 'malformed' || failure === 'bad-json';
      const poll = f.transport({ timeoutMs: malformed ? 4500 : 1000 }).poll();
      if (malformed) {
        await vi.waitFor(
          () => {
            expect(f.fake.deliveries).toHaveLength(1);
            expect(
              f.runtime.listSessions()[0]?.transportBinding,
            ).toBeUndefined();
          },
          { timeout: 1500 },
        );
      }
      await poll;
      expect(f.fake.deliveries.map(({ method }) => method)).toEqual([
        'turn/steer',
      ]);
      expect(f.fake.surfaces).toEqual([]);
      f.fake.replyLate();
      expect(await f.hook(id)).toContain('recoverable');
      expect(await f.hook(id)).toBeNull();
    },
  );

  it('allows a hook to win after a steer rejects because the turn ended', async () => {
    const f = await fixture();
    const id = f.open();
    f.emit('high', 'ended-turn');
    f.fake.beforeDelivery = () => {
      f.fake.threads.set('shared', { cwd: f.root });
    };
    const transport = f.transport({ idleInjection: 'host-enforced' });
    await transport.poll();
    expect(await f.hook(id)).toContain('ended-turn');
    await transport.poll();
    expect(f.fake.surfaces).toEqual([]);
    expect(f.fake.deliveries.map(({ method }) => method)).toEqual([
      'turn/steer',
    ]);
  });

  it('releases a batch exceeding the UTF-8 delivery cap without sending a partial surface', async () => {
    const f = await fixture();
    const id = f.open();
    f.emit('high', 'oversized-body', false, 60_000, '文'.repeat(24_000));
    await f.transport().poll();
    expect(f.fake.deliveries).toEqual([]);
    expect(await f.hook(id)).toContain('oversized-body');
  });

  it('accepts a 64-bit wire frame whose rendered text fits the delivery cap', async () => {
    const f = await fixture();
    f.open();
    f.emit('high', 'extended-frame', false, 60_000, '"'.repeat(40_000));
    await f.transport().poll();
    expect(f.fake.surfaces).toHaveLength(1);
    expect(f.fake.deliveryFrameLengths).toEqual([expect.any(Number)]);
    expect(f.fake.deliveryFrameLengths[0]).toBeGreaterThan(65_535);
    expect(
      Buffer.byteLength(steerText(f.fake.surfaces[0]?.params['input'])),
    ).toBeLessThanOrEqual(65_536);
  });

  it('falls back when the app-server is down and reinitializes after restart', async () => {
    const f = await fixture();
    const id = f.open();
    const delivery = f.transport();
    await delivery.poll();
    expect(f.runtime.listSessions()[0]?.transportBinding).toEqual({
      threadId: 'shared',
      controlSocketPath: f.controlSocketPath,
    });
    await f.fake.close();
    f.emit('high', 'while-down');
    await delivery.poll();
    expect(f.runtime.listSessions()[0]?.transportBinding).toBeUndefined();
    expect(await f.hook(id)).toContain('while-down');
    await f.fake.listen();
    f.fake.threads.set('shared', { cwd: f.root, turnId: 'replacement' });
    f.emit('high', 'while-back');
    await delivery.poll();
    expect(
      f.fake.wire.filter(({ method }) => method === 'initialize'),
    ).toHaveLength(2);
    expect(f.fake.deliveries).toHaveLength(1);
    expect(f.fake.surfaces).toEqual(f.fake.deliveries);
    expect(f.fake.surfaces[0]?.params).toMatchObject({
      threadId: 'shared',
      expectedTurnId: 'replacement',
    });
  });

  it('leaves work for hooks when a verified connection closes before the steer is written', async () => {
    const f = await fixture();
    const id = f.open();
    f.emit('high', 'known-unsent');
    const original = CodexControl.prototype.request;
    let bindingAtSend;
    vi.spyOn(CodexControl.prototype, 'request').mockImplementation(function (
      this: CodexControl,
      method,
      params,
      deadline,
    ) {
      if (method === 'turn/steer') {
        bindingAtSend = f.runtime.listSessions()[0]?.transportBinding;
        this.close();
      }
      return original.call(this, method, params, deadline);
    });
    await f.transport().poll();
    expect(bindingAtSend).toMatchObject({ threadId: 'shared' });
    expect(f.fake.deliveries).toEqual([]);
    expect(f.fake.surfaces).toEqual([]);
    expect(f.runtime.listSessions()[0]?.transportBinding).toBeUndefined();
    expect(await f.hook(id)).toContain('known-unsent');
  });

  it('isolates verified sessions and leaves embedded, mismatched workspace and mismatched ID to hooks', async () => {
    const f = await fixture();
    const a = f.open('a');
    const b = f.open('b');
    const embedded = f.open('embedded', false);
    writeHostObservation(f.root, 'a', Date.now(), {
      kind: 'daemon',
      flags: [],
    });
    writeHostObservation(f.root, 'embedded', Date.now(), {
      kind: 'tui',
      flags: ['--no-daemon'],
    });
    f.open('wrong-workspace', false);
    f.fake.threads.set('wrong-workspace', { cwd: '/', turnId: 'other' });
    f.open('wrong-id', false);
    f.fake.threads.set('wrong-id', {
      cwd: f.root,
      turnId: 'other',
      readId: 'another',
    });
    f.emit('high', 'private-a', false, 60_000, undefined, a);
    f.emit('high', 'private-b', false, 60_000, undefined, b);
    f.emit('high', 'private-embedded', false, 60_000, undefined, embedded);
    const delivery = f.transport();
    await delivery.poll();
    expect(
      f.fake.wire.some(({ method }) => method === 'thread/loaded/list'),
    ).toBe(true);
    expect(
      f.fake.surfaces.map(({ params }) => params['threadId']).sort(),
    ).toEqual(['a', 'b']);
    const aText = steerText(
      f.fake.surfaces.find(({ params }) => params['threadId'] === 'a')?.params[
        'input'
      ],
    );
    const bText = steerText(
      f.fake.surfaces.find(({ params }) => params['threadId'] === 'b')?.params[
        'input'
      ],
    );
    expect(aText).toContain('private-a');
    expect(aText).not.toContain('private-b');
    expect(bText).toContain('private-b');
    expect(bText).not.toContain('private-a');
    expect(await f.hook(a)).toBeNull();
    expect(await f.hook(b)).toBeNull();
    expect(await f.hook(embedded)).toContain('private-embedded');
    expect((await f.doctor()).codexDelivery).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hostSessionId: 'a',
          attachment: 'shared daemon',
          delivery: 'push available',
          hostMode: { mode: 'shared-daemon' },
        }),
        expect.objectContaining({
          hostSessionId: 'embedded',
          attachment: 'unknown',
          hostMode: expect.objectContaining({
            mode: 'embedded',
            cause: '--no-daemon',
          }),
          delivery: 'push unavailable',
        }),
      ]),
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    try {
      await doctorCommand.parseAsync(
        [
          '--workspace',
          f.root,
          '--dir',
          f.root,
          '--socket',
          f.socketPath,
          '--format',
          'text',
        ],
        { from: 'user' },
      );
      expect(String(log.mock.lastCall?.[0])).toContain(
        'Host mode: embedded (--no-daemon)',
      );
      await doctorCommand.parseAsync(
        [
          '--workspace',
          f.root,
          '--dir',
          f.root,
          '--socket',
          f.socketPath,
          '--format',
          'json',
        ],
        { from: 'user' },
      );
      expect(JSON.parse(String(log.mock.lastCall?.[0])).codexDelivery).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            hostSessionId: 'embedded',
            route: 'nothing delivering',
            reason: expect.stringContaining('thread not loaded:'),
            pushScope: 'active-turn-only',
            hostMode: expect.objectContaining({
              mode: 'embedded',
              cause: '--no-daemon',
            }),
          }),
        ]),
      );
    } finally {
      process.exitCode = previousExitCode;
      log.mockRestore();
    }
    expect(
      f.runtime
        .listSessions()
        .filter((row) => row.transportBinding)
        .map((row) => row.hostSessionId)
        .sort(),
    ).toEqual(['a', 'b']);
    f.fake.threads.delete('b');
    f.emit('high', 'after-invalidation', false, 60_000, undefined, b);
    await delivery.poll();
    expect(f.fake.deliveries).toHaveLength(2);
    expect(
      f.runtime.listSessions().find((row) => row.hostSessionId === 'b')
        ?.transportBinding,
    ).toBeUndefined();
    expect(await f.hook(b)).toContain('after-invalidation');
  });

  it('keeps unproven idle injection and wake off the wire even for opted-in reminder-only work', async () => {
    const f = await fixture();
    const id = f.open();
    f.fake.threads.set('shared', { cwd: f.root });
    f.emit('normal', 'opted-in', true);
    f.emit('low', 'low', true);
    const reserve = vi.spyOn(f.runtime, 'reserveDelivery');
    await f.transport().poll();
    expect(reserve.mock.results[0]?.value).toMatchObject({
      canWake: true,
      claim: { events: [] },
    });
    expect(reserve.mock.calls.map(([, lifecycle]) => lifecycle)).toEqual([
      'turn-interruptible',
      'turn-idle',
    ]);
    expect(f.fake.deliveries).toEqual([]);
    expect(await f.hook(id)).toContain('Monitored changes');
    expect(await f.hook(id, 'turn-idle')).toContain('Monitored changes');
  });

  it('checks wake permission over the reservation including a non-rendered coalesced row', async () => {
    const f = await fixture();
    const id = f.open();
    f.fake.threads.set('shared', { cwd: f.root });
    f.emit('high', 'visible-consent', true);
    f.emit('normal', 'hidden-veto');
    const reserve = vi.spyOn(f.runtime, 'reserveDelivery');
    await f.transport().poll();
    expect(reserve.mock.results[0]?.value).toMatchObject({
      canWake: false,
      claim: {
        events: [expect.objectContaining({ title: 'visible-consent' })],
        coalescedNormalCount: 1,
      },
    });
    expect(f.fake.deliveries).toEqual([]);
    expect(await f.hook(id)).toContain('visible-consent');
  });

  it.each(['before-send', 'before-acceptance'] as const)(
    'releases idle-only work when a user turn starts %s and retries normal before low',
    async (transition) => {
      const f = await fixture();
      const id = f.open();
      f.fake.threads.set('shared', { cwd: f.root });
      f.emit('normal', 'normal');
      f.emit('low', 'low');
      const startUserTurn = vi.fn(() => {
        f.fake.threads.set('shared', { cwd: f.root, turnId: 'user-turn' });
      });
      let initialAttempt = true;
      if (transition === 'before-send') {
        const request = CodexControl.prototype.request;
        vi.spyOn(CodexControl.prototype, 'request').mockImplementation(
          function (this: CodexControl, method, params, deadline) {
            if (initialAttempt && method === 'thread/inject_items') {
              expect(f.fake.deliveries).toEqual([]);
              expect(
                f.runtime.listSessions()[0]?.transportBinding?.threadId,
              ).toBe('shared');
              startUserTurn();
            }
            return request.call(this, method, params, deadline);
          },
        );
      } else {
        f.fake.beforeDelivery = startUserTurn;
      }
      const reserve = vi.spyOn(f.runtime, 'reserveDelivery');
      const commit = vi.spyOn(f.runtime, 'commitDelivery');
      const delivery = f.transport({ idleInjection: 'host-enforced' });
      await delivery.poll();
      initialAttempt = false;
      expect(startUserTurn).toHaveBeenCalledTimes(1);
      expect(f.fake.deliveries.map(({ method }) => method)).toEqual([
        'thread/inject_items',
      ]);
      expect(f.fake.surfaces).toEqual([]);
      expect(commit).not.toHaveBeenCalled();
      f.fake.threads.set('shared', { cwd: f.root });
      f.fake.beforeDelivery = undefined;
      reserve.mockClear();
      await delivery.poll();
      expect(f.fake.surfaces.map(({ method }) => method)).toEqual([
        'thread/inject_items',
        'thread/inject_items',
      ]);
      expect(reserve.mock.calls.map(([, lifecycle]) => lifecycle)).toEqual([
        'turn-interruptible',
        'turn-idle',
      ]);
      expect(
        reserve.mock.results.map(({ value }) => value?.claim.urgency),
      ).toEqual(['normal', 'low']);
      expect(commit).toHaveBeenCalledTimes(2);
      expect(await f.hook(id)).toBeNull();
      expect(await f.hook(id, 'turn-idle')).toBeNull();
    },
  );

  it('reports verified push and failed revalidation in text and JSON doctor output', async () => {
    const f = await fixture();
    f.open();
    const delivery = f.transport();
    await delivery.poll();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const exitCode = process.exitCode;
    const doctor = async (format: 'text' | 'json') => {
      log.mockClear();
      await doctorCommand.parseAsync(
        [
          '--workspace',
          f.root,
          '--dir',
          f.root,
          '--socket',
          f.socketPath,
          '--format',
          format,
        ],
        { from: 'user' },
      );
      const output = log.mock.lastCall?.[0];
      if (typeof output !== 'string') throw new Error('Expected doctor output');
      return output;
    };
    try {
      expect(await doctor('text')).toContain(
        'Codex "shared": app-server push.',
      );
      expect(JSON.parse(await doctor('json'))).toMatchObject({
        codexDelivery: [
          {
            hostSessionId: 'shared',
            route: 'app-server push',
          },
        ],
      });
      f.fake.threads.delete('shared');
      await delivery.poll();
      expect(await doctor('text')).toContain(
        'Codex "shared": nothing delivering.',
      );
      expect(JSON.parse(await doctor('json'))).toMatchObject({
        codexDelivery: [
          {
            hostSessionId: 'shared',
            route: 'nothing delivering',
            reason: expect.stringContaining('not listed'),
          },
        ],
      });
    } finally {
      process.exitCode = exitCode;
      log.mockRestore();
    }
  });

  it('continues pushing to another lead when one history exceeds the receive cap', async () => {
    const f = await fixture();
    const large = f.open('large');
    const small = f.open('small');
    f.fake.threads.set('large', {
      cwd: f.root,
      turnId: 'turn-large',
      oversizedHistory: true,
    });
    const delivery = f.transport();
    for (const batch of ['first', 'second']) {
      f.emit('high', `large-${batch}`, false, 60_000, undefined, large);
      f.emit('high', `small-${batch}`, false, 60_000, undefined, small);
      await delivery.poll();
    }
    expect(f.fake.surfaces.map(({ params }) => params['threadId'])).toEqual([
      'small',
      'small',
    ]);
    expect(
      f.fake.wire.filter(
        ({ method, params }) =>
          method === 'thread/read' && params['threadId'] === 'large',
      ),
    ).toHaveLength(2);
    expect(await f.hook(large)).toContain('large-second');
  });

  it('rejects a response after lease expiry even before the ordinary RPC timeout', async () => {
    const f = await fixture({ leaseMs: 2500 });
    const id = f.open();
    f.emit('high', 'expired-lease');
    f.fake.failure = 'timeout';
    const commit = vi.spyOn(f.runtime, 'commitDelivery');
    const poll = f.transport().poll();
    await vi.waitFor(() => {
      expect(f.fake.hasHeldDelivery).toBe(true);
    });
    vi.setSystemTime(Date.now() + 2600);
    expect(f.fake.replyLate(true)).toBe(true);
    await poll;
    expect(f.fake.surfaces).toHaveLength(1);
    expect(commit).not.toHaveBeenCalled();
    expect(await f.hook(id)).toContain('expired-lease');
  });

  it.each([
    'unsent',
    'known-rejected',
    'unknown-late-acceptance',
    'accepted-uncommitted',
  ] as const)('recovers a daemon restart with a %s request', async (state) => {
    const f = await fixture();
    const id = f.open();
    f.emit('high', 'restart-recovery');
    const first = f.transport();
    const release = vi.spyOn(f.runtime, 'releaseDelivery');
    const commit = vi.spyOn(f.runtime, 'commitDelivery');
    if (state === 'known-rejected') f.fake.failure = 'error';
    if (state === 'unknown-late-acceptance') f.fake.failure = 'timeout';
    const pause =
      state === 'unknown-late-acceptance'
        ? undefined
        : pauseSteer(state === 'unsent' ? 'before-send' : 'after-result');
    const oldPoll = first.poll();
    if (pause) await pause.reached;
    else
      await vi.waitFor(() => {
        expect(f.fake.hasHeldDelivery).toBe(true);
      });
    const oldAttempts = f.fake.deliveries.slice();
    expect(oldAttempts).toHaveLength(state === 'unsent' ? 0 : 1);
    expect(f.fake.surfaces).toEqual(
      state === 'accepted-uncommitted' ? oldAttempts : [],
    );
    expect(commit).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(f.runtime.previewSettledHighDelivery(id)).toEqual([]);
    const restarted = await f.reopen();
    expect(restarted.previewSettledHighDelivery(id)).toHaveLength(1);
    const retired = first.close();
    pause?.resume();
    await retired;
    await oldPoll;
    f.fake.failure = undefined;
    await f.transport({}, restarted).poll();
    const newAttempts = f.fake.deliveries.slice(oldAttempts.length);
    expect(newAttempts).toHaveLength(1);
    expect(newAttempts[0]?.params).toMatchObject({
      threadId: 'shared',
      expectedTurnId: 'turn-shared',
    });
    if (state === 'unknown-late-acceptance') f.fake.replyLate(true);
    const expectedSurfaces =
      state === 'unknown-late-acceptance'
        ? [...newAttempts, ...oldAttempts]
        : state === 'accepted-uncommitted'
          ? [...oldAttempts, ...newAttempts]
          : newAttempts;
    expect(f.fake.surfaces).toHaveLength(expectedSurfaces.length);
    expectedSurfaces.forEach((surface, index) => {
      expect(f.fake.surfaces[index]).toBe(surface);
    });
    expect(restarted.listSessions()[0]?.transportBinding).toBeDefined();
    expect(await f.hook(id)).toBeNull();
  });

  it('leaves a final direct-post offer surfaceable exactly once when a verified client closes before write', async () => {
    const f = await fixture();
    const id = f.open();
    const post = f.runtime.postMessage({
      sessionId: id,
      body: 'Final post for hooks',
    });
    f.emit('high', 'mixed-monitor-event');
    const request = CodexControl.prototype.request;
    let retireClient: (() => void) | undefined;
    vi.spyOn(CodexControl.prototype, 'request').mockImplementation(function (
      this: CodexControl,
      method,
      params,
      deadline,
    ) {
      if (method === 'thread/read') {
        retireClient = () => {
          this.close();
        };
      }
      return request.call(this, method, params, deadline);
    });
    const reserve = f.runtime.reserveDelivery.bind(f.runtime);
    const closeBeforeWrite = vi.fn(() => {
      retireClient?.();
    });
    let bindingAtClose;
    vi.spyOn(f.runtime, 'reserveDelivery').mockImplementationOnce((...args) => {
      const reservation = reserve(...args);
      bindingAtClose = f.runtime.listSessions()[0]?.transportBinding;
      closeBeforeWrite();
      return reservation;
    });
    const prepare = vi.spyOn(f.runtime, 'preparePostDelivery');
    await f.transport().poll();
    expect(bindingAtClose).toMatchObject({ threadId: 'shared' });
    expect(closeBeforeWrite).toHaveBeenCalledTimes(1);
    expect(f.runtime.listSessions()[0]?.transportBinding).toBeUndefined();
    expect(f.fake.deliveries).toEqual([]);
    expect(f.fake.surfaces).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
    // Even after verification recovers, Codex leaves the whole batch to hooks.
    await f.transport().poll();
    expect(f.fake.deliveries).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
    const output = await f.hook(id);
    expect(output).toContain('Final post for hooks');
    expect(output).toContain('mixed-monitor-event');
    expect(prepare).toHaveBeenCalledWith(
      expect.any(String),
      [post.eventId],
      undefined,
    );
    expect(await f.hook(id)).toBeNull();
    expect(
      await listEventsClient({ sessionId: id, unreadOnly: true }, f.socketPath),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: post.eventId })]),
    );
  });
});
