/** Exercise recovery through the built hooks and MCP channel against real daemon processes. */
import { execFile, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  renameSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import net from 'node:net';
import Database from 'better-sqlite3';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callDaemon, resolveSocketPath } from '../daemon-ipc.js';
import { channelTranscriptLine } from '../claude-channel-transcript.test-support.js';
import { cliEntry } from '../detached-spawn.js';
import { writeLocalState } from '../local-state.js';
import { workspaceHash } from '../workspace-paths.js';

const cli = cliEntry();
const exec = promisify(execFile);
const hostSessionId = 'delivery-liveness';
const cleanups: (() => Promise<void>)[] = [];

/** Isolate the CLI's runtime files and optional detached children. */
function makeWorkspace(customDb = false) {
  const workspace = mkdtempSync(path.join(tmpdir(), 'w-'));
  const data = path.join(workspace, 'data');
  const derived = path.join(
    data,
    'agentmonitors',
    'workspaces',
    workspaceHash(workspace),
  );
  const socket = resolveSocketPath(path.join(derived, 'agentmonitors.sock'));
  const db = path.join(customDb ? workspace : derived, 'inbox.db');
  const transcriptPath = path.join(workspace, `${hostSessionId}.jsonl`);
  writeFileSync(transcriptPath, '');
  const env = {
    ...process.env,
    AGENTMONITORS_DB: customDb ? db : '',
    AGENTMONITORS_SOCKET: '',
    XDG_DATA_HOME: data,
  };
  const run = (args: string[]) =>
    exec(process.execPath, [cli, ...args], {
      cwd: workspace,
      env,
      timeout: 15_000,
    });
  const hookEnv = { ...env, AGENTMONITORS_DB: '' };
  const hook = (command: string, hookEvent: string, args: string[] = []) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [cli, ...command.split(' '), ...args],
        {
          cwd: workspace,
          env: hookEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 15_000,
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.once('error', reject);
      child.stdin.once('error', reject);
      child.once('close', (code, signal) => {
        if (code === 0) resolve(stdout);
        else
          reject(
            new Error(
              `${command} exited ${String(code)}/${String(signal)}: ${stderr}`,
            ),
          );
      });
      child.stdin.end(
        JSON.stringify({
          session_id: hostSessionId,
          transcript_path: transcriptPath,
          cwd: workspace,
          hook_event_name: hookEvent,
        }),
      );
    });
  writeLocalState(workspace, {
    enabled: true,
    socket,
    reapAfterMs: 0,
  });
  cleanups.push(() => {
    rmSync(workspace, { recursive: true, force: true });
    return Promise.resolve();
  });
  return { workspace, socket, db, env, run, hook };
}

/** Start through the CLI and admit an unread observation before killing the daemon. */
async function startSession(customDb = false) {
  const { workspace, socket, db, env, run, hook } = makeWorkspace(customDb);
  const monitors = path.join(workspace, '.claude', 'monitors');
  const monitor = path.join(monitors, 'file-change');
  const watched = path.join(workspace, 'watched.txt');
  mkdirSync(monitor, { recursive: true });
  writeFileSync(watched, 'baseline');
  writeFileSync(
    path.join(monitor, 'MONITOR.md'),
    [
      '---',
      'name: Delivery liveness',
      'watch:',
      '  type: file-fingerprint',
      "  globs: ['watched.txt']",
      "  interval: '1s'",
      'urgency: normal',
      '---',
      'Inspect the changed file.',
      '',
    ].join('\n'),
  );

  // Baseline before admission makes the pre-crash event a real observation.
  await run(['daemon', 'once', monitors, '--workspace', workspace]);
  const original = spawn(
    process.execPath,
    [
      cli,
      'daemon',
      'run',
      monitors,
      '--workspace',
      workspace,
      '--poll-ms',
      '100',
      '--reap-after-ms',
      '0',
    ],
    { cwd: workspace, env, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  original.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exit = new Promise<NodeJS.Signals | null>((resolve, reject) => {
    original.once('error', reject);
    original.once('close', (_code, signal) => resolve(signal));
  });
  const ipc = { socketPath: socket, timeoutMs: 500 };
  const status = () => callDaemon('status', {}, ipc);
  const stopReplacement = async (): Promise<void> => {
    const serving = await status().catch(() => undefined);
    if (serving) {
      await run(['daemon', 'stop', '--socket', socket]);
      await vi.waitFor(async () => {
        await expect(status()).rejects.toThrow();
      });
    }
  };
  cleanups.push(async () => {
    original.kill('SIGKILL');
    await exit;
    await stopReplacement();
  });
  await vi.waitFor(
    async () => {
      if (original.exitCode === null)
        expect((await status()).pid).toBe(original.pid);
    },
    { timeout: 8_000 },
  );
  expect(original.exitCode, stderr).toBeNull();
  await hook('session start', 'SessionStart');
  const session = (await callDaemon('session.list', {}, ipc)).find(
    (row) => row.hostSessionId === hostSessionId,
  );
  if (!session)
    throw new Error('SessionStart did not register the test session');
  const unread = () =>
    callDaemon('events.list', { sessionId: session.id, unreadOnly: true }, ipc);
  writeFileSync(watched, 'first recorded change');
  await vi.waitFor(
    async () => {
      expect(await unread()).toHaveLength(1);
    },
    { timeout: 8_000 },
  );
  const [before] = await unread();
  if (!before) throw new Error('No pre-crash unread event');

  return {
    workspace,
    socket,
    db,
    env,
    status,
    unread,
    before,
    originalPid: original.pid,
    exit,
    deliver: (args?: string[]) =>
      hook('hook deliver', 'UserPromptSubmit', args),
    async crash() {
      expect(original.kill('SIGKILL')).toBe(true);
      expect(await exit).toBe('SIGKILL');
      writeFileSync(watched, 'second change while the daemon was down');
    },
  };
}

afterEach(async () => {
  try {
    for (const cleanup of cleanups.reverse()) await cleanup();
  } finally {
    cleanups.length = 0;
  }
});

it('restarts on the next hook, delivers the unread event, and catches up the file source', async () => {
  const session = await startSession();
  await session.crash();
  const output = await session.deliver();
  expect(output).toContain('additionalContext');
  expect(output).toContain('events list');
  expect((await session.status()).pid).not.toBe(session.originalPid);
  await vi.waitFor(
    async () => {
      const unread = await session.unread();
      expect(unread).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: session.before.id,
            deliveryState: 'claimed',
          }),
        ]),
      );
      expect(unread.some((event) => event.id !== session.before.id)).toBe(true);
    },
    { timeout: 8_000 },
  );
});

/** Channel content is consumed through the real MCP notification wire. */
const channelNotification = z.object({
  method: z.literal('notifications/claude/channel'),
  params: z.object({
    content: z.string(),
    meta: z.record(z.string(), z.unknown()).optional(),
  }),
});

/** Record the messages a host receives from a real channel subprocess. */
async function connectChannel(
  workspace: string,
  env: NodeJS.ProcessEnv,
  override?: string,
): Promise<string[]> {
  const notifications: string[] = [];
  const client = new Client({ name: 'delivery-liveness', version: '1' });
  client.setNotificationHandler(channelNotification, ({ params }) => {
    notifications.push(params.content);
    const deliveryId = params.meta?.['delivery_id'];
    if (typeof deliveryId === 'string') {
      appendFileSync(
        path.join(workspace, `${hostSessionId}.jsonl`),
        channelTranscriptLine(hostSessionId, deliveryId),
      );
    }
  });
  cleanups.push(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        cli,
        'channel',
        'serve',
        '--workspace',
        workspace,
        '--host-session-id',
        hostSessionId,
        '--poll-ms',
        '100',
        ...(override ? ['--socket', override] : []),
      ],
      cwd: workspace,
      env: Object.fromEntries(
        Object.entries(env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
    }),
  );
  return notifications;
}

it('leaves a manually overridden database down and gives its exact restart command', async () => {
  const session = await startSession(true);
  await session.crash();
  const actualDb = path.join(
    realpathSync(session.workspace),
    path.basename(session.db),
  );
  const output = await session.deliver();
  expect(output).toContain(
    `agentmonitors doctor --workspace '${session.workspace}'`,
  );
  expect(output).toContain(
    `AGENTMONITORS_DB='${actualDb}' agentmonitors daemon run --detach --workspace '${session.workspace}' --socket '${session.socket}' '${path.join(session.workspace, '.claude', 'monitors')}'`,
  );
  expect(await session.deliver()).toBe('');
  await expect(session.status()).rejects.toThrow();
});

async function channelHeartbeat(
  session: Awaited<ReturnType<typeof startSession>>,
  check: (value: unknown) => void,
) {
  const registry = path.join(
    session.env.XDG_DATA_HOME,
    'agentmonitors',
    'transports',
  );
  await vi.waitFor(
    () => {
      const record = readdirSync(registry).find((name) =>
        name.startsWith('channel-'),
      );
      if (!record) throw new Error('No channel heartbeat');
      check(JSON.parse(readFileSync(path.join(registry, record), 'utf8')));
    },
    { timeout: 5_000 },
  );
}

it('restarts on a channel poll and surfaces the pre-crash unread event', async () => {
  const session = await startSession();
  const transcript = path.join(session.workspace, `${hostSessionId}.jsonl`);
  rmSync(transcript);
  const notifications = await connectChannel(session.workspace, session.env);
  await channelHeartbeat(session, (heartbeat) =>
    expect(heartbeat).toHaveProperty('sessionId'),
  );
  await session.crash();
  writeFileSync(transcript, '');
  await vi.waitFor(
    async () => {
      expect(
        notifications.some((notice) => notice.includes('events list')),
      ).toBe(true);
      expect((await session.status()).pid).not.toBe(session.originalPid);
      expect(await session.unread()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: session.before.id,
            deliveryState: 'claimed',
          }),
        ]),
      );
    },
    { timeout: 9_000 },
  );
});

it('restarts when a bound channel has no confirmation source', async () => {
  const session = await startSession();
  rmSync(path.join(session.workspace, `${hostSessionId}.jsonl`));
  await connectChannel(session.workspace, session.env);
  await channelHeartbeat(session, (heartbeat) =>
    expect(heartbeat).toHaveProperty('sessionId'),
  );
  await session.crash();
  await vi.waitFor(
    async () => {
      expect((await session.status()).pid).not.toBe(session.originalPid);
    },
    { timeout: 9_000 },
  );
});

it('admits exactly one replacement when two hook processes encounter the crash together', async () => {
  const session = await startSession();
  await session.crash();
  const countSweeps = () => {
    const db = new Database(session.db, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      return db.prepare('SELECT COUNT(*) FROM restart_sweeps').pluck().get();
    } finally {
      db.close();
    }
  };
  const before = countSweeps();
  await Promise.all([session.deliver(), session.deliver()]);
  expect(countSweeps()).toBe(Number(before) + 1);
  const replacement = await session.status();
  expect(replacement.pid).not.toBe(session.originalPid);
  await vi.waitFor(() => {
    const table = spawnSync('ps', ['-axww', '-o', 'pid=,command='], {
      encoding: 'utf8',
    });
    expect(table.status, table.stderr).toBe(0);
    const contenders = table.stdout
      .split('\n')
      .filter(
        (line) =>
          line.includes(` daemon run `) &&
          line.includes(`--socket ${session.socket} `),
      );
    expect(
      contenders.map((line) => Number(line.trim().split(/\s+/, 1)[0])),
    ).toEqual([replacement.pid]);
  });
});

it('puts one outage notice in hook context when an explicit socket cannot be restarted', async () => {
  const { workspace, hook } = makeWorkspace();
  const deliver = () =>
    hook('hook deliver', 'UserPromptSubmit', [
      '--socket',
      path.join(workspace, 'a'),
    ]);
  const concurrent = await Promise.all([deliver(), deliver()]);
  const [notice] = concurrent.filter(Boolean);
  expect(concurrent.filter(Boolean)).toHaveLength(1);
  expect(notice).toContain('additionalContext');
  expect(notice).toContain('AgentMon: Monitor delivery is unavailable.');
  expect(await deliver()).toBe('');
});

it('leaves a replaced socket inode intact when the old daemon stops', async () => {
  const session = await startSession();
  const oldSocket = path.join(session.workspace, 'old');
  renameSync(session.socket, oldSocket);
  const successor = net.createServer((connection) => connection.end());
  successor.listen(session.socket);
  await once(successor, 'listening');
  try {
    await callDaemon('stop', {}, { socketPath: oldSocket });
    expect(await session.exit).toBeNull();
    expect(existsSync(session.socket)).toBe(true);
    const connection = net.connect(session.socket);
    await once(connection, 'connect');
    connection.destroy();
  } finally {
    successor.close();
    await once(successor, 'close');
  }
});

it('keeps an unattached channel from restarting the daemon or emitting an advisory', async () => {
  const session = await startSession();
  await session.crash();
  const notifications = await connectChannel(session.workspace, session.env);
  const registry = path.join(
    session.env.XDG_DATA_HOME,
    'agentmonitors',
    'transports',
  );
  const heartbeat = () => {
    const record = readdirSync(registry).find((name) =>
      name.startsWith('channel-'),
    );
    if (!record) throw new Error('No channel heartbeat');
    return readFileSync(path.join(registry, record), 'utf8');
  };
  await channelHeartbeat(session, (record) =>
    expect(record).not.toHaveProperty('sessionId'),
  );
  const first = heartbeat();
  await vi.waitFor(() => expect(heartbeat()).not.toBe(first), {
    timeout: 3_000,
  });
  await expect(session.status()).rejects.toThrow();
  expect(notifications).toEqual([]);
});

function preventDaemonStart(
  session: Awaited<ReturnType<typeof startSession>>,
): void {
  writeLocalState(session.workspace, {
    enabled: true,
    socket: session.socket,
    db: session.db,
    reapAfterMs: 0,
    claimTtlMs: 'claim-ttl-ms: invalid',
  });
}

it('uses hook context when an attached channel has never proven the route', async () => {
  const session = await startSession();
  rmSync(path.join(session.workspace, `${hostSessionId}.jsonl`));
  const notifications = await connectChannel(session.workspace, session.env);
  await channelHeartbeat(session, (record) =>
    expect(record).toHaveProperty('sessionId'),
  );
  preventDaemonStart(session);
  await session.crash();
  expect(await session.deliver()).toContain('Monitor delivery is unavailable.');
  expect(await session.deliver()).toBe('');
  expect(notifications).toEqual([]);
});

it('confirms an advisory on the channel and suppresses it on the subsequent hook', async () => {
  const session = await startSession();
  const notifications = await connectChannel(session.workspace, session.env);
  await channelHeartbeat(session, (record) =>
    expect(record).toHaveProperty('channelRoute.state', 'confirmed'),
  );
  preventDaemonStart(session);
  await session.crash();
  const advisories = () =>
    notifications.filter((notice) =>
      notice.includes('Monitor delivery is unavailable.'),
    );
  await vi.waitFor(() => expect(advisories()).toHaveLength(1), {
    timeout: 9_000,
  });
  expect(await session.deliver()).toBe('');
  expect(advisories()).toHaveLength(1);
});
