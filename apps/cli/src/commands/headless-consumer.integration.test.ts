/**
 * A headless consumer with no resident daemon (issue #802): a timer runs
 * `daemon once`, then lists, acts on and acknowledges the unread events of its
 * own lead session. With no daemon accepting the connection, `session
 * open|list|close` and `events list|ack` run the same core methods against the
 * workspace's persisted store; a daemon that received a request but never
 * answered is reported as an unknown outcome and the store is left untouched.
 *
 * Every case drives the built CLI as a subprocess.
 *
 * @see ../../../../docs/specs/005-cli-reference.md (In-process vs. socket commands)
 * @see ../../../../docs/specs/002-runtime-delivery.md §12
 */
import { execFile } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/** Nx completes the package build before this suite consumes the shared bundle. */
const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
const execute = promisify(execFile);
const NOTICE =
  'No daemon running — used the persisted store for this workspace directly.';

let root: string;
let monitors: string;
let watched: string;
/** Nothing listens here unless a case starts its own fake daemon. */
let socketPath: string;
let env: NodeJS.ProcessEnv;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'am-headless-')));
  monitors = path.join(root, '.claude', 'monitors');
  watched = path.join(root, 'watched.txt');
  socketPath = path.join(root, 'daemon.sock');
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => key !== 'AGENTMONITORS_DB' && key !== 'AGENTMONITORS_SOCKET',
    ),
  );
  // No AGENTMONITORS_DB: the store is the one the workspace resolves to, the
  // same one `daemon once` writes, so the case proves both agree on it.
  env = {
    ...inherited,
    HOME: root,
    XDG_DATA_HOME: path.join(root, 'data'),
  };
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
  for (const cleanup of cleanups.splice(0)) await cleanup();
  rmSync(root, { recursive: true, force: true });
});

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function agentmonitors(args: string[]): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execute(process.execPath, [cli, ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const failed = error as {
      stdout?: string;
      stderr?: string;
      code?: number;
    };
    return {
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? '',
      exitCode: typeof failed.code === 'number' ? failed.code : 1,
    };
  }
}

/** One `daemon once` tick for this workspace. */
async function tick(): Promise<void> {
  const result = await agentmonitors([
    'daemon',
    'once',
    monitors,
    '--workspace',
    root,
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
}

/** Change the watched file past the previous whole-second mtime. */
async function change(content: string): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  writeFileSync(watched, content);
}

async function openSession(): Promise<string> {
  const result = await agentmonitors([
    'session',
    'open',
    '--host-session-id',
    'ci-watcher',
    '--socket',
    socketPath,
    '--format',
    'id',
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stderr).toContain(NOTICE);
  return result.stdout.trim();
}

interface ListedEvent {
  id: string;
  monitorId: string;
  deliveryState?: string;
}

async function unread(sessionId: string): Promise<ListedEvent[]> {
  const result = await agentmonitors([
    'events',
    'list',
    '--session',
    sessionId,
    '--unread',
    '--socket',
    socketPath,
    '--format',
    'json',
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
  // The notice stays off stdout so the JSON remains parseable.
  expect(result.stderr).toContain(NOTICE);
  return JSON.parse(result.stdout) as ListedEvent[];
}

/** A fake daemon that accepts each request and closes without replying. */
async function silentDaemon(): Promise<string[]> {
  const received: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end === -1) return;
      received.push(
        (JSON.parse(buffer.slice(0, end)) as { method: string }).method,
      );
      socket.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return received;
}

describe('headless consumer without a resident daemon (issue #802)', () => {
  it('opens a session, then lists and acknowledges what each `daemon once` projected into it', async () => {
    writeFileSync(watched, 'v1');
    const sessionId = await openSession();
    expect(sessionId).toMatch(/^[0-9A-Z]{26}$/);

    // Baseline, then one change: exactly one unread event for the session.
    await tick();
    await change('v2');
    await tick();
    const first = await unread(sessionId);
    expect(first).toHaveLength(1);
    expect(first[0]?.monitorId).toBe('watcher');

    const ack = await agentmonitors([
      'events',
      'ack',
      '--session',
      sessionId,
      '--event-ids',
      first[0]?.id ?? '',
      '--socket',
      socketPath,
    ]);
    expect(ack.exitCode, ack.stderr).toBe(0);
    expect(ack.stdout).toContain('Acknowledged events.');
    expect(ack.stderr).toContain(NOTICE);
    expect(await unread(sessionId)).toEqual([]);

    // Re-opening the same host session resumes it; the next change arrives
    // as the only unread event, and the acknowledged one stays acknowledged.
    expect(await openSession()).toBe(sessionId);
    await change('v3');
    await tick();
    const second = await unread(sessionId);
    expect(second).toHaveLength(1);
    expect(second[0]?.id).not.toBe(first[0]?.id);

    // A bare ack (no ids) acknowledges everything unread.
    const ackAll = await agentmonitors([
      'events',
      'ack',
      '--session',
      sessionId,
      '--socket',
      socketPath,
    ]);
    expect(ackAll.exitCode, ackAll.stderr).toBe(0);
    expect(await unread(sessionId)).toEqual([]);

    const listed = await agentmonitors([
      'session',
      'list',
      '--socket',
      socketPath,
      '--format',
      'json',
    ]);
    expect(listed.exitCode, listed.stderr).toBe(0);
    expect(listed.stderr).toContain(NOTICE);
    expect(
      (JSON.parse(listed.stdout) as { id: string; status: string }[]).map(
        ({ id, status }) => ({ id, status }),
      ),
    ).toEqual([{ id: sessionId, status: 'active' }]);

    const closed = await agentmonitors([
      'session',
      'close',
      sessionId,
      '--socket',
      socketPath,
      '--format',
      'json',
    ]);
    expect(closed.exitCode, closed.stderr).toBe(0);
    expect((JSON.parse(closed.stdout) as { status: string }).status).toBe(
      'dormant',
    );
    // Three ticks with two whole-second mtime waits, each a CLI subprocess.
  }, 30_000);

  it('never applies an ack in-process once a daemon received it without replying', async () => {
    writeFileSync(watched, 'v1');
    const sessionId = await openSession();
    await tick();
    await change('v2');
    await tick();
    const [event] = await unread(sessionId);
    expect(event).toBeDefined();

    const received = await silentDaemon();
    const ack = await agentmonitors([
      'events',
      'ack',
      '--session',
      sessionId,
      '--socket',
      socketPath,
    ]);
    expect(received).toEqual(['events.ack']);
    expect(ack.exitCode).toBe(3);
    expect(ack.stderr).toContain('Events ack outcome unknown');
    expect(ack.stderr).not.toContain(NOTICE);

    // Nothing behind the silent daemon's back: the event is still unread.
    for (const cleanup of cleanups.splice(0)) await cleanup();
    expect((await unread(sessionId)).map(({ id }) => id)).toEqual([event?.id]);
  }, 30_000);

  it('never opens a session in-process once a daemon received the request without replying', async () => {
    const received = await silentDaemon();
    const open = await agentmonitors([
      'session',
      'open',
      '--host-session-id',
      'ci-watcher',
      '--socket',
      socketPath,
    ]);
    expect(received).toEqual(['session.open']);
    expect(open.exitCode).toBe(3);
    expect(open.stderr).toContain('Session open outcome unknown');

    for (const cleanup of cleanups.splice(0)) await cleanup();
    const listed = await agentmonitors([
      'session',
      'list',
      '--socket',
      socketPath,
      '--format',
      'json',
    ]);
    expect(listed.exitCode, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual([]);
  });
});
