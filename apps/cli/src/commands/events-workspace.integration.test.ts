/**
 * `events list` without `--session` reads the workspace's events (issue #866).
 * Every case drives the built CLI, against a live daemon and against the
 * no-daemon persisted store.
 *
 * @see ../../../../docs/specs/005-cli-reference.md §11.1
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeLocalState } from '../local-state.js';

/** Nx completes the package build before this suite consumes the shared bundle. */
const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
const execute = promisify(execFile);

let root: string;
let monitors: string;
let socketPath: string;
let env: NodeJS.ProcessEnv;
let daemon: ChildProcess | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'am-wsev-')));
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

async function stopDaemon(): Promise<void> {
  const child = daemon;
  daemon = undefined;
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
  }
}

afterEach(async () => {
  await stopDaemon();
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

interface Listed {
  id: string;
  monitorId: string;
  urgency: string;
  createdAt: string;
  title: string;
  summary: string;
  diffText: string | null;
  deliveryState?: string;
}

const tick = () => ['daemon', 'once', monitors, '--workspace', root];

/** Two events for `watcher`, materialized by `daemon once` ticks. */
async function seed(): Promise<void> {
  writeFileSync(path.join(root, 'watched.txt'), 'v1\n');
  await succeed(tick());
  for (const content of ['v2\n', 'v3\n']) {
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    writeFileSync(path.join(root, 'watched.txt'), content);
    await succeed(tick());
  }
}

async function list(...args: string[]): Promise<Listed[]> {
  return JSON.parse(
    await succeed(['events', 'list', ...args, '--format', 'json']),
  ) as Listed[];
}

// Each case spawns many CLI subprocesses.
describe.each([
  ['no-daemon store', false],
  ['live daemon', true],
])('workspace events list (%s)', { timeout: 90_000 }, (_label, live) => {
  it('lists, filters and rejects with no session ever opened', async () => {
    await seed();
    if (live) await startDaemon();
    const probe = await agentmonitors(['events', 'list']);
    expect(probe.stderr.includes('No daemon running')).toBe(!live);
    expect(await succeed(['session', 'list', '--format', 'json'])).toBe('[]');

    const events = await list();
    expect(events).toHaveLength(2);
    const [newest, oldest] = events as [Listed, Listed];
    for (const event of events) {
      expect(event).toMatchObject({ monitorId: 'watcher', urgency: 'normal' });
      expect(event.id).not.toBe('');
      expect(Number.isNaN(Date.parse(event.createdAt))).toBe(false);
      expect(event.title).not.toBe('');
      expect(event.summary).toContain('watched.txt');
      expect(event).not.toHaveProperty('deliveryState');
    }
    expect(newest.diffText).toContain('+ 1: v3');

    const text = await succeed(['events', 'list', '--format', 'text']);
    expect(text).toContain(
      `${newest.id}  watcher  normal  ${newest.createdAt}  `,
    );
    expect(text).toContain('\n    + 1: v3');
    expect(text).not.toMatch(/unread|claimed|acknowledged/);
    expect(await succeed(['events', 'list', '--format', 'id'])).toBe(
      `${newest.id}\n${oldest.id}`,
    );

    expect(await list('--monitor', 'watcher')).toHaveLength(2);
    expect((await list('--limit', '1')).map((event) => event.id)).toEqual([
      newest.id,
    ]);
    expect(
      (await list('--since', oldest.createdAt)).map((event) => event.id),
    ).toEqual([newest.id]);
    // A known monitor with nothing matching is empty, not unknown.
    expect(
      await list('--monitor', 'watcher', '--since', newest.createdAt),
    ).toEqual([]);
    // Events recorded for another workspace are not listed.
    expect(await list('--workspace', path.join(root, 'elsewhere'))).toEqual([]);

    const rejected: [string[], string][] = [
      [['--monitor', 'no-such'], 'Unknown monitor: no-such.'],
      [['--since', 'yesterday'], '--since must be an ISO-8601'],
      [['--since', '2026-02-30'], '--since must be an ISO-8601'],
      [['--limit', '0'], '--limit must be a whole number'],
      [['--unread'], '--unread is per session and needs --session'],
      [['--since-baseline'], '--since-baseline is per session'],
      [['--session', ''], 'Session not found: '],
    ];
    for (const [args, message] of rejected) {
      const result = await agentmonitors(['events', 'list', ...args]);
      expect(result.exitCode, args.join(' ')).toBe(1);
      expect(result.stderr).toContain(message);
      expect(result.stdout).toBe('');
    }
  });

  it("leaves a lead session's delivery state unchanged", async () => {
    const sessionId = await openSession('host-1');
    await seed();
    if (live) await startDaemon();
    const before = await list('--session', sessionId, '--unread');
    expect(before).toHaveLength(2);

    expect(await list()).toHaveLength(2);
    await succeed(['events', 'list', '--format', 'text']);

    expect(await list('--session', sessionId, '--unread')).toEqual(before);
    expect(before.map((event) => event.deliveryState)).toEqual([
      'unread',
      'unread',
    ]);
  });

  it("keeps a session's direct post out of the workspace listing", async () => {
    const sessionId = await openSession('host-1');
    await seed();
    // `post` needs a daemon, so the store case stops it again afterwards.
    await startDaemon();
    await succeed(['post', 'private-note', '--session', sessionId]);
    if (!live) await stopDaemon();

    expect(await list('--session', sessionId)).toContainEqual(
      expect.objectContaining({
        monitorId: 'message/post',
        body: 'private-note',
      }),
    );
    const workspaceList = await succeed(['events', 'list', '--format', 'json']);
    expect(workspaceList).not.toContain('message/post');
    expect(workspaceList).not.toContain('private-note');

    for (const monitorId of ['message/post', `ephemeral:${sessionId}/x`]) {
      const result = await agentmonitors([
        'events',
        'list',
        '--monitor',
        monitorId,
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('belong to one session');
      expect(result.stderr).toContain('--session <id>');
      expect(result.stdout).toBe('');
    }
    expect(
      await list('--session', sessionId, '--monitor', 'message/post'),
    ).toHaveLength(1);
  });

  it('accepts a monitor that is defined but has never run', async () => {
    if (live) {
      await startDaemon();
    }
    mkdirSync(path.join(monitors, 'idle'), { recursive: true });
    writeFileSync(path.join(monitors, 'idle', 'MONITOR.md'), 'not yet valid\n');
    expect(await list('--monitor', 'idle')).toEqual([]);
  });
});

describe('workspace events list scope', { timeout: 90_000 }, () => {
  it('refuses a named daemon that serves another workspace', async () => {
    await seed();
    await startDaemon();
    const elsewhere = path.join(root, 'elsewhere');
    mkdirSync(elsewhere);

    for (const extra of [[], ['--monitor', 'watcher']]) {
      const result = await agentmonitors([
        'events',
        'list',
        '--workspace',
        elsewhere,
        '--socket',
        socketPath,
        ...extra,
      ]);
      expect(result.exitCode, result.stdout).toBe(1);
      expect(result.stderr).toContain(
        `serves workspace ${root}, not ${elsewhere}`,
      );
      expect(result.stdout).toBe('');
    }
    expect(await list('--socket', socketPath)).toHaveLength(2);
  });

  it('creates no store when the workspace has none', async () => {
    const fresh = path.join(root, 'fresh');
    mkdirSync(fresh);
    // Not an enabled workspace, so it resolves to the default database.
    const store = path.join(
      root,
      '.local',
      'share',
      'agentmonitors',
      'inbox.db',
    );

    const text = await agentmonitors([
      'events',
      'list',
      '--workspace',
      fresh,
      '--format',
      'text',
    ]);
    expect(text.exitCode, text.stderr).toBe(0);
    expect(text.stdout).toBe('No events found.\n');
    expect(await list('--workspace', fresh)).toEqual([]);
    expect(existsSync(store)).toBe(false);
    // The control: the same environment does create it once something writes.
    await succeed(['daemon', 'once', monitors, '--workspace', fresh]);
    expect(existsSync(store)).toBe(true);
  });
});
