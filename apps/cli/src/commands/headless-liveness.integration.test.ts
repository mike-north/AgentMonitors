/**
 * A headless consumer's polls keep its session, and so its daemon, alive (002
 * §6.2 and §10.2, issue #808). The inactivity threshold is not configurable
 * from the CLI, so elapsed time is simulated by moving the stored activity time
 * back. Drives the built CLI and a real backgrounded daemon.
 */
import { execFile } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { daemonAvailable } from '../daemon-ipc.js';
import { writeLocalState } from '../local-state.js';

/** Nx completes the package build before this suite consumes the shared bundle. */
const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
const execute = promisify(execFile);
const REAP_AFTER_MS = 1_500;

let root: string;
let socketPath: string;
let dbPath: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'am-live-')));
  socketPath = path.join(root, 'daemon.sock');
  dbPath = path.join(root, 'workspace.db');
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => key !== 'AGENTMONITORS_DB' && key !== 'AGENTMONITORS_SOCKET',
    ),
  );
  env = { ...inherited, HOME: root, XDG_DATA_HOME: path.join(root, 'data') };
  writeLocalState(root, { enabled: true, socket: socketPath, db: dbPath });
  mkdirSync(path.join(root, '.claude', 'monitors', 'watcher'), {
    recursive: true,
  });
  writeFileSync(
    path.join(root, '.claude', 'monitors', 'watcher', 'MONITOR.md'),
    [
      '---',
      'watch:',
      '  type: file-fingerprint',
      '  globs:',
      "    - 'watched.txt'",
      `  cwd: ${JSON.stringify(root)}`,
      'urgency: normal',
      '---',
      'Inspect.',
      '',
    ].join('\n'),
  );
});

afterEach(async () => {
  // The daemon is this test's own; ask it to stop over its private socket.
  if (await daemonAvailable(socketPath)) {
    await agentmonitors(['daemon', 'stop']);
  }
  await waitUntilDown();
  rmSync(root, { recursive: true, force: true });
});

async function agentmonitors(
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return await execute(process.execPath, [cli, ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
}

async function waitUntilDown(): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (await daemonAvailable(socketPath)) {
    if (Date.now() > deadline) throw new Error('The daemon did not stop');
    await delay(100);
  }
}

/** Make the session look as if `minutes` passed since its last activity. */
function idleFor(sessionId: string, minutes: number): void {
  const db = new Database(dbPath);
  try {
    db.prepare(
      'UPDATE agent_sessions SET last_active_at = last_active_at - ? WHERE id = ?',
    ).run(minutes * 60, sessionId);
  } finally {
    db.close();
  }
}

describe('headless session liveness with a real daemon (issue #808)', () => {
  it('keeps the daemon up while the session is polled and lets it reap afterwards', async () => {
    await agentmonitors([
      'daemon',
      'run',
      '--detach',
      '--poll-ms',
      '100',
      '--reap-after-ms',
      String(REAP_AFTER_MS),
    ]);
    const opened = await agentmonitors([
      'session',
      'open',
      '--host-session-id',
      'watcher',
    ]);
    expect(opened.stderr).toContain('goes dormant after 30 minutes');
    expect(opened.stderr).toContain(
      `(--reap-after-ms ${String(REAP_AFTER_MS)})`,
    );
    expect(opened.stderr).toContain('`agentmonitors daemon stop`, then');
    const session = /Opened session: (\S+)/.exec(opened.stdout)?.[1] ?? '';

    // Each gap is inside the threshold; together they are far beyond it.
    for (let poll = 0; poll < 4; poll += 1) {
      idleFor(session, 25);
      await agentmonitors([
        'events',
        'list',
        '--session',
        session,
        '--unread',
        '--format',
        'json',
      ]);
      await delay(REAP_AFTER_MS);
    }
    expect(await daemonAvailable(socketPath)).toBe(true);

    idleFor(session, 31);
    await waitUntilDown();
  }, 60_000);
});
