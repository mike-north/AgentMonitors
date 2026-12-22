/**
 * `events list` and `events ack` reject ids they do not know (issue #840).
 * Every case drives the built CLI, against a live daemon and against the
 * no-daemon persisted store.
 *
 * @see ../../../../docs/specs/005-cli-reference.md §11
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeLocalState } from '../local-state.js';
import { registerChannelToolHandlers } from './channel.js';

/** Nx completes the package build before this suite consumes the shared bundle. */
const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
const execute = promisify(execFile);

let root: string;
let monitors: string;
let socketPath: string;
let env: NodeJS.ProcessEnv;
let daemon: ChildProcess | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'am-ids-')));
  monitors = path.join(root, '.claude', 'monitors');
  socketPath = path.join(root, 'd.sock');
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        key !== 'AGENTMONITORS_DB' &&
        key !== 'AGENTMONITORS_SOCKET' &&
        key !== 'CLAUDE_PROJECT_DIR',
    ),
  );
  env = { ...inherited, HOME: root, XDG_DATA_HOME: path.join(root, 'data') };
  writeLocalState(root, {
    enabled: true,
    socket: socketPath,
    db: path.join(root, 'workspace.db'),
  });
  mkdirSync(path.join(monitors, 'watcher'), { recursive: true });
  writeFileSync(
    path.join(monitors, 'watcher', 'MONITOR.md'),
    [
      '---',
      'watch:',
      '  type: file-fingerprint',
      '  globs:',
      "    - 'watched.txt'",
      `  cwd: ${JSON.stringify(root)}`,
      "  interval: '1s'",
      'urgency: normal',
      '---',
      'Inspect.',
      '',
    ].join('\n'),
  );
});

afterEach(async () => {
  const child = daemon;
  daemon = undefined;
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
  }
  rmSync(root, { recursive: true, force: true });
});

async function agentmonitors(args: string[]) {
  try {
    const { stdout, stderr } = await execute(process.execPath, [cli, ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const failed = error as { stdout: string; stderr: string; code: number };
    return {
      stdout: failed.stdout,
      stderr: failed.stderr,
      exitCode: failed.code,
    };
  }
}

async function succeed(args: string[]): Promise<string> {
  const result = await agentmonitors(args);
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout.trim();
}

function openSession(hostSessionId: string): Promise<string> {
  return succeed([
    'session',
    'open',
    '--host-session-id',
    hostSessionId,
    '--format',
    'id',
  ]);
}

/** One session with one unread event, projected by `daemon once`. */
async function seed(): Promise<{ sessionId: string; eventId: string }> {
  const sessionId = await openSession('host-1');
  const tick = ['daemon', 'once', monitors, '--workspace', root];
  writeFileSync(path.join(root, 'watched.txt'), 'v1');
  await succeed(tick);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  writeFileSync(path.join(root, 'watched.txt'), 'v2');
  await succeed(tick);
  const events = JSON.parse(
    await succeed([
      'events',
      'list',
      '--session',
      sessionId,
      '--format',
      'json',
    ]),
  ) as { id: string }[];
  expect(events).toHaveLength(1);
  return { sessionId, eventId: events[0]?.id ?? '' };
}

async function startDaemon(): Promise<void> {
  daemon = spawn(process.execPath, [cli, 'daemon', 'run', monitors], {
    cwd: root,
    // A long poll keeps the daemon from adding events during the assertions.
    env: { ...env, AGENTMONITORS_SOCKET: socketPath },
    stdio: 'ignore',
  });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = await agentmonitors([
      'daemon',
      'status',
      '--socket',
      socketPath,
    ]);
    // `daemon status` exits 0 with no daemon too, so read what it reports.
    if (status.stdout.includes('Daemon running: yes')) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('daemon did not start');
}

describe.each([
  ['no-daemon store', false],
  ['live daemon', true],
])('events unknown ids (%s)', (_label, live) => {
  it('rejects unknown sessions and event ids, and counts acknowledgements', async () => {
    const { sessionId, eventId } = await seed();
    if (live) await startDaemon();
    const probe = await agentmonitors([
      'events',
      'list',
      '--session',
      sessionId,
    ]);
    expect(probe.stderr.includes('No daemon running')).toBe(!live);

    for (const unknown of ['does-not-exist', 'host-1', '']) {
      for (const args of [
        ['events', 'list', '--session', unknown],
        ['events', 'ack', '--session', unknown, '--event-ids', eventId],
      ]) {
        const result = await agentmonitors(args);
        expect(result.exitCode, args.join(' ')).toBe(1);
        expect(result.stderr).toContain(`Session not found: ${unknown}`);
        expect(result.stdout).toBe('');
      }
    }

    for (const empty of ['', ',']) {
      const result = await agentmonitors([
        'events',
        'ack',
        '--session',
        sessionId,
        '--event-ids',
        empty,
      ]);
      expect(result.exitCode, JSON.stringify(empty)).toBe(1);
      expect(result.stderr).toContain('--event-ids named no event ids');
      expect(result.stdout).toBe('');
    }

    // Another session's event id is as unknown as a made-up one.
    const otherId = await openSession('host-2');
    const crossSession = await agentmonitors([
      'events',
      'ack',
      '--session',
      otherId,
      '--event-ids',
      eventId,
    ]);
    expect(crossSession.exitCode).toBe(1);
    expect(crossSession.stderr).toContain(
      `Events not found in session ${otherId}: ${eventId}.`,
    );
    expect(crossSession.stdout).toBe('');

    const rejected = await agentmonitors([
      'events',
      'ack',
      '--session',
      sessionId,
      '--event-ids',
      `${eventId},bogus-1,bogus-2`,
    ]);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr).toContain(
      `Events not found in session ${sessionId}: bogus-1, bogus-2. Nothing was acknowledged; retry with the remaining ids.`,
    );
    expect(rejected.stdout).toBe('');
    const unread = await succeed([
      'events',
      'list',
      '--session',
      sessionId,
      '--unread',
      '--format',
      'text',
    ]);
    expect(unread.split('\n')).toHaveLength(1);
    expect(unread).toContain(eventId);

    const ack = [
      'events',
      'ack',
      '--session',
      sessionId,
      '--event-ids',
      eventId,
    ];
    expect(await succeed(ack)).toBe('Acknowledged 1 event.');
    expect(await succeed(ack)).toBe('Acknowledged 0 events.');
  });
});

describe('agentmon_ack unknown ids', () => {
  it("rejects another session's event and leaves it unread", async () => {
    const { sessionId, eventId } = await seed();
    const otherId = await openSession('host-2');
    await startDaemon();

    const server = new Server(
      { name: 'ack-test', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    registerChannelToolHandlers(server, {
      resolveSession: () => Promise.resolve(otherId),
      socketPath,
    });
    const client = new Client({ name: 'ack-test', version: '1.0.0' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const result = await client.callTool({
        name: 'agentmon_ack',
        arguments: { event_ids: [eventId, 'bogus'] },
      });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        {
          type: 'text',
          text: `Acknowledge failed: Events not found in session ${otherId}: ${eventId}, bogus. Nothing was acknowledged; retry with the remaining ids.`,
        },
      ]);
    } finally {
      await client.close();
      await server.close();
    }

    const unread = await succeed([
      'events',
      'list',
      '--session',
      sessionId,
      '--unread',
      '--format',
      'text',
    ]);
    expect(unread).toContain(eventId);
  });
});

describe('events --help', () => {
  it('names the compact format', async () => {
    const help = (await succeed(['events', 'list', '--help'])).replace(
      /\s+/g,
      ' ',
    );
    expect(help).toContain('text is compact, one line per event');
  });
});
