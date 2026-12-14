/** Exercise recovery through the built hooks and MCP channel against real daemon processes. */
import { execFile, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callDaemon } from '../daemon-ipc.js';
import { channelTranscriptLine } from '../claude-channel-transcript.test-support.js';
import { cliEntry } from '../detached-spawn.js';
import { writeLocalState } from '../local-state.js';

const cli = cliEntry();
const exec = promisify(execFile);
const hostSessionId = 'delivery-liveness';
const cleanups: (() => Promise<void>)[] = [];

/** Isolate the CLI's runtime files and optional detached children. */
function makeWorkspace() {
  const workspace = mkdtempSync(path.join(tmpdir(), 'w-'));
  const socket = path.join(workspace, 's');
  const db = path.join(workspace, 'inbox.db');
  const transcriptPath = path.join(workspace, `${hostSessionId}.jsonl`);
  writeFileSync(transcriptPath, '');
  const env = {
    ...process.env,
    AGENTMONITORS_DB: db,
    AGENTMONITORS_SOCKET: socket,
    XDG_DATA_HOME: path.join(workspace, 'data'),
  };
  const run = (args: string[]) =>
    exec(process.execPath, [cli, ...args], {
      cwd: workspace,
      env,
      timeout: 15_000,
    });
  const hook = (command: string, hookEvent: string, args: string[] = []) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [cli, ...command.split(' '), ...args],
        {
          cwd: workspace,
          env,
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
  writeLocalState(workspace, { enabled: true, socket, db, reapAfterMs: 0 });
  cleanups.push(() => {
    rmSync(workspace, { recursive: true, force: true });
    return Promise.resolve();
  });
  return { workspace, socket, env, run, hook };
}

/** Start through the CLI and admit an unread observation before killing the daemon. */
async function startSession() {
  const { workspace, socket, env, run, hook } = makeWorkspace();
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
      '--socket',
      socket,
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
    env,
    status,
    unread,
    before,
    originalPid: original.pid,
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

it('restarts on a channel poll and surfaces the pre-crash unread event', async () => {
  const session = await startSession();
  await session.crash();
  const notifications = await connectChannel(session.workspace, session.env);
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

it('restarts after a bound channel loses its confirmation source', async () => {
  const session = await startSession();
  rmSync(path.join(session.workspace, `${hostSessionId}.jsonl`));
  await connectChannel(session.workspace, session.env);
  const registry = path.join(
    session.env.XDG_DATA_HOME,
    'agentmonitors',
    'transports',
  );
  await vi.waitFor(() => {
    const record = readdirSync(registry).find((name) =>
      name.startsWith('channel-'),
    );
    if (record === undefined) throw new Error('no channel heartbeat yet');
    const heartbeat = readFileSync(path.join(registry, record), 'utf8');
    expect(JSON.parse(heartbeat)).toHaveProperty('sessionId');
  });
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
  await Promise.all([session.deliver(), session.deliver()]);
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

it('sends one channel advisory across multiple failed polls against an alternate socket', async () => {
  const { workspace, env } = makeWorkspace();
  const notifications = await connectChannel(
    workspace,
    env,
    path.join(workspace, 'a'),
  );
  await vi.waitFor(() => {
    expect(notifications).toEqual([
      expect.stringContaining('Monitor delivery is unavailable.'),
    ]);
  });
  const registry = path.join(env.XDG_DATA_HOME, 'agentmonitors', 'transports');
  const record = readdirSync(registry).find((name) =>
    name.startsWith('channel-'),
  );
  if (!record) throw new Error('Channel did not record its polling heartbeat');
  const heartbeat = () => readFileSync(path.join(registry, record), 'utf8');
  const first = heartbeat();
  await vi.waitFor(() => expect(heartbeat()).not.toBe(first));
  const second = heartbeat();
  await vi.waitFor(() => expect(heartbeat()).not.toBe(second));
  expect(notifications).toEqual([
    expect.stringContaining('Monitor delivery is unavailable.'),
  ]);
});
