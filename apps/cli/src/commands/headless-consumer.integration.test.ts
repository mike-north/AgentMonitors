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
  existsSync,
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
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeLocalState } from '../local-state.js';
import { NO_WORKSPACE_DAEMON_MESSAGE } from '../manual-daemon.js';

/** Nx completes the package build before this suite consumes the shared bundle. */
const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
const execute = promisify(execFile);
const NOTICE =
  'No daemon running — used the persisted store for this workspace directly.';

let root: string;
let monitors: string;
let watched: string;
/**
 * The enabled workspace's own socket and per-workspace db. Nothing listens on
 * the socket unless a case starts its own fake daemon there.
 */
let socketPath: string;
let dbPath: string;
let env: NodeJS.ProcessEnv;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'am-headless-')));
  monitors = path.join(root, '.claude', 'monitors');
  watched = path.join(root, 'watched.txt');
  socketPath = path.join(root, 'daemon.sock');
  dbPath = path.join(root, 'workspace.db');
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => key !== 'AGENTMONITORS_DB' && key !== 'AGENTMONITORS_SOCKET',
    ),
  );
  // No AGENTMONITORS_DB or AGENTMONITORS_SOCKET: every command resolves the
  // enabled workspace's own socket and per-workspace db from its local state,
  // the same db `daemon once` writes, so the cases prove they agree on it.
  env = {
    ...inherited,
    HOME: root,
    XDG_DATA_HOME: path.join(root, 'data'),
  };
  writeLocalState(root, { enabled: true, socket: socketPath, db: dbPath });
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

/** Age a session past the inactivity threshold without waiting for it. */
function ageSession(sessionId: string, status: 'active' | 'dormant'): void {
  const db = new Database(dbPath);
  try {
    db.prepare(
      'UPDATE agent_sessions SET status = ?, last_active_at = last_active_at - 3600 WHERE id = ?',
    ).run(status, sessionId);
  } finally {
    db.close();
  }
}

/** The stored status and whole-second activity time of a session. */
function liveness(sessionId: string): {
  status: string;
  lastActiveAt: number;
} {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .prepare(
        'SELECT status, last_active_at AS lastActiveAt FROM agent_sessions WHERE id = ?',
      )
      .get(sessionId) as { status: string; lastActiveAt: number };
  } finally {
    db.close();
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
    '--format',
    'json',
  ]);
  expect(result.exitCode, result.stderr).toBe(0);
  // The notice stays off stdout so the JSON remains parseable.
  expect(result.stderr).toContain(NOTICE);
  return JSON.parse(result.stdout) as ListedEvent[];
}

/**
 * A fake daemon on `at`. `reply` returns the response line for a request, or
 * `undefined` to close the connection without replying. Returns the methods
 * it received.
 */
async function fakeDaemon(
  reply: (request: { id: string; method: string }) => object | undefined,
  at = socketPath,
): Promise<string[]> {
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
      const request = JSON.parse(buffer.slice(0, end)) as {
        id: string;
        method: string;
      };
      received.push(request.method);
      const response = reply(request);
      if (response === undefined) socket.destroy();
      else socket.end(`${JSON.stringify(response)}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(at, resolve);
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return received;
}

/** Accepts each request and closes without replying. */
function silentDaemon(): Promise<string[]> {
  return fakeDaemon(() => undefined);
}

/** Session rows in the workspace's own db. */
function storedSessions(): { id: string; status: string }[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .prepare('SELECT id, status FROM agent_sessions ORDER BY id')
      .all() as { id: string; status: string }[];
  } finally {
    db.close();
  }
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
    ]);
    expect(ack.exitCode, ack.stderr).toBe(0);
    expect(ack.stdout).toContain('Acknowledged 1 event.');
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

    // A bare ack would skip rows a live daemon's in-flight delivery still
    // leases, which only that daemon knows, so the store path refuses it
    // and leaves the event unread.
    const bare = await agentmonitors(['events', 'ack', '--session', sessionId]);
    expect(bare.exitCode).toBe(1);
    expect(bare.stderr).toContain(NOTICE);
    expect(bare.stderr).toContain('`events ack` needs --event-ids');
    expect((await unread(sessionId)).map(({ id }) => id)).toEqual([
      second[0]?.id,
    ]);
    const ackSecond = await agentmonitors([
      'events',
      'ack',
      '--session',
      sessionId,
      '--event-ids',
      second[0]?.id ?? '',
    ]);
    expect(ackSecond.exitCode, ackSecond.stderr).toBe(0);
    expect(await unread(sessionId)).toEqual([]);

    const listed = await agentmonitors(['session', 'list', '--format', 'json']);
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
      '--format',
      'json',
    ]);
    expect(closed.exitCode, closed.stderr).toBe(0);
    expect((JSON.parse(closed.stdout) as { status: string }).status).toBe(
      'dormant',
    );
    // Every write landed in the enabled workspace's own db, never the
    // global default under XDG_DATA_HOME.
    expect(storedSessions()).toEqual([{ id: sessionId, status: 'dormant' }]);
    expect(existsSync(path.join(root, 'data'))).toBe(false);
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
    const ack = await agentmonitors(['events', 'ack', '--session', sessionId]);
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
    ]);
    expect(received).toEqual(['session.open']);
    expect(open.exitCode).toBe(3);
    expect(open.stderr).toContain('Session open outcome unknown');

    for (const cleanup of cleanups.splice(0)) await cleanup();
    const listed = await agentmonitors(['session', 'list', '--format', 'json']);
    expect(listed.exitCode, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual([]);
  });

  it('keeps the no-daemon diagnostic for a named socket without --workspace', async () => {
    const named = path.join(root, 'elsewhere.sock');
    for (const args of [
      ['session', 'list', '--socket', named],
      ['events', 'ack', '--session', 'session-1', '--socket', named],
    ]) {
      const result = await agentmonitors(args);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe(`Error: ${NO_WORKSPACE_DAEMON_MESSAGE}\n`);
    }
    expect(existsSync(dbPath)).toBe(false);
  });

  it('refuses the store when the workspace daemon answers but the named socket does not', async () => {
    const received = await fakeDaemon(({ id, method }) =>
      method === 'ping' ? { id, result: { ok: true } } : undefined,
    );
    const result = await agentmonitors([
      'events',
      'ack',
      '--session',
      'session-1',
      '--workspace',
      root,
      '--socket',
      path.join(root, 'elsewhere.sock'),
    ]);
    expect(received).toEqual(['ping']);
    expect(result.exitCode).toBe(1);
    // A transport diagnostic: stderr text even with --format json.
    const json = await agentmonitors([
      'session',
      'list',
      '--workspace',
      root,
      '--socket',
      path.join(root, 'elsewhere.sock'),
      '--format',
      'json',
    ]);
    expect(json.exitCode).toBe(1);
    expect(json.stdout).toBe('');
    expect(json.stderr).toContain('a daemon is running for workspace');
    expect(result.stderr).toContain(
      `a daemon is running for workspace ${root} at ${socketPath}`,
    );
    expect(result.stderr).not.toContain(NOTICE);
    expect(existsSync(dbPath)).toBe(false);
  });

  it("reports a live daemon's refusal and never retries it in-process", async () => {
    const received = await fakeDaemon(({ id }) => ({
      id,
      error: 'Session not found: session-1',
    }));
    const result = await agentmonitors([
      'events',
      'ack',
      '--session',
      'session-1',
    ]);
    expect(received).toEqual(['events.ack']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Session not found: session-1');
    expect(result.stderr).not.toContain(NOTICE);
    expect(existsSync(dbPath)).toBe(false);
  });

  it('prints no store notice when a daemon answers', async () => {
    await fakeDaemon(({ id }) => ({ id, result: [] }));
    const result = await agentmonitors(['session', 'list', '--format', 'json']);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(result.stderr).toBe('');
    expect(existsSync(dbPath)).toBe(false);
  });

  it('uses the store for a named socket when --workspace names the store', async () => {
    const named = path.join(root, 'elsewhere.sock');
    const viaFlag = await agentmonitors([
      'session',
      'open',
      '--host-session-id',
      'ci-watcher',
      '--workspace',
      root,
      '--socket',
      named,
      '--format',
      'id',
    ]);
    expect(viaFlag.exitCode, viaFlag.stderr).toBe(0);
    expect(viaFlag.stderr).toContain(NOTICE);

    // The environment's socket counts as named too.
    env = { ...env, AGENTMONITORS_SOCKET: named };
    const unnamedStore = await agentmonitors(['session', 'list']);
    expect(unnamedStore.exitCode).toBe(1);
    expect(unnamedStore.stderr).toBe(`Error: ${NO_WORKSPACE_DAEMON_MESSAGE}\n`);
    const viaEnv = await agentmonitors([
      'session',
      'list',
      '--workspace',
      root,
      '--format',
      'json',
    ]);
    expect(viaEnv.exitCode, viaEnv.stderr).toBe(0);
    expect(viaEnv.stderr).toContain(NOTICE);
    expect(
      (JSON.parse(viaEnv.stdout) as { id: string }[]).map(({ id }) => id),
    ).toEqual([viaFlag.stdout.trim()]);
    expect(storedSessions()).toEqual([
      { id: viaFlag.stdout.trim(), status: 'active' },
    ]);
  });

  it.each(['list', 'ack'])(
    'counts a store-path `events %s` as activity (issue #808)',
    async (command) => {
      const session = await openSession();
      ageSession(session, 'dormant');
      const before = liveness(session);

      const result = await agentmonitors(
        command === 'list'
          ? ['events', 'list', '--session', session]
          : ['events', 'ack', '--session', session, '--event-ids', 'none'],
      );
      // An unknown id is refused and is not a successful acknowledgement.
      if (command === 'ack') {
        expect(result.exitCode).toBe(1);
        expect(liveness(session)).toEqual(before);
        writeFileSync(watched, 'one');
        await tick();
        await change('two');
        await tick();
        const [event] = await unread(session);
        ageSession(session, 'dormant');
        const ack = await agentmonitors([
          'events',
          'ack',
          '--session',
          session,
          '--event-ids',
          event?.id ?? '',
        ]);
        expect(ack.exitCode, ack.stderr).toBe(0);
      } else {
        expect(result.exitCode, result.stderr).toBe(0);
      }

      expect(liveness(session).status).toBe('active');
      expect(liveness(session).lastActiveAt).toBeGreaterThan(
        before.lastActiveAt,
      );
    },
    30_000,
  );

  it('notes the inactivity bound on stderr, never in JSON output', async () => {
    const open = (format: string) =>
      agentmonitors([
        'session',
        'open',
        '--host-session-id',
        'ci-watcher',
        '--format',
        format,
      ]);

    const text = await open('text');
    expect(text.stderr).toContain('goes dormant after 30 minutes');
    expect(text.stderr).toContain(
      'agentmonitors daemon run --detach --reap-after-ms 0',
    );
    expect(text.stdout).not.toContain('dormant');

    const json = await open('json');
    expect(json.stderr).not.toContain('dormant after');
    expect(() => JSON.parse(json.stdout) as unknown).not.toThrow();
  });
});
