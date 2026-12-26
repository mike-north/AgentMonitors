/**
 * Issue #536: a daemon that dies mid-session must not stall delivery silently.
 * Every case drives the built CLI through its real hook commands and stdin
 * payloads, with an isolated data root, so recovery runs on the workspace's
 * derived default endpoint exactly as installed hooks reach it.
 */
import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { callDaemon, resolveSocketPath } from '../daemon-ipc.js';
import { startRecordPaths } from '../daemon-start.js';
import { writeLocalState } from '../local-state.js';

const CLI_PATH = path.resolve(import.meta.dirname, '../../dist/index.cjs');
const directories: string[] = [];
const daemonPids: number[] = [];
const servers: net.Server[] = [];

afterEach(async () => {
  for (const pid of daemonPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  for (const server of servers.splice(0))
    await new Promise((resolve) => server.close(resolve));
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  workspace: string;
  env: NodeJS.ProcessEnv;
  watched: string;
}

/** An enabled workspace on its default endpoint under a private data root. */
function fixture(): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), 'am-liveness-'));
  directories.push(root);
  const workspace = path.join(root, 'ws');
  const monitorDir = path.join(workspace, '.claude', 'monitors', 'change');
  mkdirSync(monitorDir, { recursive: true });
  mkdirSync(path.join(root, 'home'));
  const watched = path.join(workspace, 'watched.txt');
  writeFileSync(watched, 'before');
  writeFileSync(
    path.join(monitorDir, 'MONITOR.md'),
    [
      '---',
      'name: Liveness fixture',
      'watch:',
      '  type: file-fingerprint',
      "  globs: ['watched.txt']",
      `  cwd: ${JSON.stringify(workspace)}`,
      "  interval: '1s'",
      'urgency: normal',
      '---',
      'Inspect the changed file.',
      '',
    ].join('\n'),
  );
  // Never reap while the test is running.
  writeLocalState(workspace, { enabled: true, reapAfterMs: 0 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    CLAUDE_PROJECT_DIR: workspace,
  };
  delete env['AGENTMONITORS_DB'];
  delete env['AGENTMONITORS_SOCKET'];
  return { workspace, env, watched };
}

/** Run a hook command the way the plugin does: payload on stdin. */
function hook(
  f: Fixture,
  args: string[],
  payload: Record<string, unknown>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: f.workspace,
      env: f.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${args.join(' ')} timed out\n${stderr}`));
    }, 25_000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(
      JSON.stringify({ session_id: 'host-1', cwd: f.workspace, ...payload }),
    );
  });
}

const sessionStart = (f: Fixture) =>
  hook(f, ['session', 'start'], { hook_event_name: 'SessionStart' });
const sessionEnd = (f: Fixture) =>
  hook(f, ['session', 'end'], { hook_event_name: 'SessionEnd' });
const deliver = (f: Fixture) =>
  hook(f, ['hook', 'deliver'], { hook_event_name: 'UserPromptSubmit' });

/** The socket and database session start persisted for sibling hooks. */
function endpoint(f: Fixture): { socket: string; db: string } {
  const text = readFileSync(
    path.join(f.workspace, '.claude', 'agentmonitors.local.md'),
    'utf8',
  );
  const socket = /^socket: (.+)$/m.exec(text)?.[1];
  const db = /^db: (.+)$/m.exec(text)?.[1];
  if (!socket || !db) throw new Error(`no endpoint persisted:\n${text}`);
  return { socket, db };
}

async function daemonPid(socket: string): Promise<number> {
  const status = await callDaemon('status', {}, { socketPath: socket });
  daemonPids.push(status.pid);
  return status.pid;
}

async function waitFor(
  label: string,
  predicate: () => Promise<boolean> | boolean,
  ms = 15_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch {
      // Not yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${label} timed out`);
}

async function killDaemon(socket: string): Promise<void> {
  const pid = await daemonPid(socket);
  process.kill(pid, 'SIGKILL');
  await waitFor('daemon death', () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
}

describe('delivery liveness after a daemon dies mid-session (issue #536)', () => {
  it('restarts the daemon from the next delivery hook and delivers the pre-crash unread event', async () => {
    const f = fixture();
    const started = await sessionStart(f);
    expect(started.code, started.stderr).toBe(0);
    const { socket } = endpoint(f);
    const sessions = await callDaemon(
      'session.list',
      {},
      { socketPath: socket },
    );
    const session = sessions.find((s) => s.hostSessionId === 'host-1');
    expect(session?.status).toBe('active');

    // Let the source take its baseline, then change the file.
    await waitFor('baseline', async () => {
      const explain = await callDaemon(
        'history.list',
        {},
        { socketPath: socket },
      );
      return explain.length > 0;
    });
    writeFileSync(f.watched, 'changed before the crash');
    await waitFor('unread event', async () => {
      const events = await callDaemon(
        'events.list',
        { sessionId: session?.id ?? '', unreadOnly: true },
        { socketPath: socket },
      );
      return events.length === 1;
    });

    await killDaemon(socket);

    const delivered = await deliver(f);
    expect(delivered.code).toBe(0);
    expect(delivered.stderr).toContain('restarted the workspace daemon');
    expect(delivered.stdout).toContain('additionalContext');
    expect(delivered.stdout).not.toContain('Monitor delivery is');
    const newPid = await daemonPid(socket);
    expect(newPid).toBeGreaterThan(0);
    const after = await callDaemon(
      'events.list',
      { sessionId: session?.id ?? '' },
      { socketPath: socket },
    );
    expect(after).toHaveLength(1);
    expect(after[0]?.deliveryState).not.toBe('unread');

    const attempts = JSON.parse(
      readFileSync(startRecordPaths(socket).record, 'utf8'),
    ) as { attempts: { outcome: string; origin: string }[] };
    expect(attempts.attempts.map((a) => a.outcome)).toEqual([
      'started',
      'started',
    ]);
  });

  it('never reopens an explicitly ended session when recovery restarts the daemon', async () => {
    const f = fixture();
    expect((await sessionStart(f)).code).toBe(0);
    const { socket } = endpoint(f);
    expect((await sessionEnd(f)).code).toBe(0);
    await killDaemon(socket);

    const delivered = await deliver(f);
    expect(delivered.code).toBe(0);
    const sessions = await callDaemon(
      'session.list',
      {},
      { socketPath: socket },
    );
    const session = sessions.find((s) => s.hostSessionId === 'host-1');
    expect(session?.status).toBe('dormant');
    expect(session?.endedAt).toBeInstanceOf(Date);

    // A later SessionStart (a resume) is a newer registration and reopens it.
    expect((await sessionStart(f)).code).toBe(0);
    const resumed = (
      await callDaemon('session.list', {}, { socketPath: socket })
    ).find((s) => s.hostSessionId === 'host-1');
    expect(resumed?.status).toBe('active');
    await daemonPid(socket);
  });

  it('says why when the daemon cannot start, backs off, and always exits zero', async () => {
    const f = fixture();
    expect((await sessionStart(f)).code).toBe(0);
    const { socket, db } = endpoint(f);
    await killDaemon(socket);
    // Make the database unopenable: a directory where the file belongs.
    for (const suffix of ['', '-wal', '-shm'])
      rmSync(`${db}${suffix}`, { force: true });
    mkdirSync(db);

    const failed = await deliver(f);
    expect(failed.code).toBe(0);
    expect(failed.stdout).toContain('Monitor delivery is down');
    expect(failed.stdout).toContain('before it was ready');

    const held = await deliver(f);
    expect(held.code).toBe(0);
    expect(held.stdout).toContain('automatic starts are paused until');
    expect(held.stdout).toContain('agentmonitors doctor');

    // SessionStart under the same backoff reports it and exits zero.
    const start = await sessionStart(f);
    expect(start.code).toBe(0);
    expect(start.stderr).toContain('automatic starts are paused until');

    const record = JSON.parse(
      readFileSync(startRecordPaths(socket).record, 'utf8'),
    ) as { attempts: { outcome: string }[] };
    expect(record.attempts.map((a) => a.outcome)).toEqual([
      'started',
      'failed',
    ]);
  });

  it('names the restart command instead of starting a custom endpoint', async () => {
    const f = fixture();
    const socket = resolveSocketPath(path.join(f.workspace, 'custom.sock'));
    const db = path.join(f.workspace, 'custom.db');
    writeLocalState(f.workspace, { enabled: true, socket, db, reapAfterMs: 0 });
    expect((await sessionStart(f)).code).toBe(0);
    await killDaemon(socket);

    const delivered = await deliver(f);
    expect(delivered.code).toBe(0);
    expect(delivered.stdout).toContain('custom daemon endpoint');
    expect(delivered.stdout).toContain(
      `agentmonitors daemon run --detach --workspace '${f.workspace}' --socket '${socket}'`,
    );
    await expect(
      callDaemon('ping', {}, { socketPath: socket, timeoutMs: 300 }),
    ).rejects.toThrow();
  });

  it('makes no lifecycle or delivery write to a daemon on another protocol', async () => {
    const f = fixture();
    const socket = resolveSocketPath(path.join(f.workspace, 'old.sock'));
    writeLocalState(f.workspace, { enabled: true, socket, reapAfterMs: 0 });
    // An older daemon: it answers ping without a protocol version.
    const methods: string[] = [];
    const server = net.createServer((connection) => {
      connection.setEncoding('utf8');
      let buffer = '';
      connection.on('data', (chunk: string) => {
        buffer += chunk;
        const line = buffer.split('\n')[0];
        if (line === undefined || !buffer.includes('\n')) return;
        const request = JSON.parse(line) as { id: string; method: string };
        methods.push(request.method);
        connection.end(
          `${JSON.stringify({ id: request.id, result: request.method === 'ping' ? { ok: true } : [] })}\n`,
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));

    const delivered = await deliver(f);
    expect(delivered.code).toBe(0);
    expect(delivered.stdout).toContain('Monitor delivery is paused');
    expect(delivered.stdout).toContain(
      `agentmonitors daemon stop --socket '${socket}'`,
    );
    const start = await sessionStart(f);
    expect(start.code).toBe(0);
    expect((await sessionEnd(f)).code).toBe(0);
    expect(methods.every((method) => method === 'ping')).toBe(true);
    expect(methods.length).toBeGreaterThanOrEqual(3);
  });
});

/** Claude Code's payload `cwd` follows `cd`; the project directory does not. */
describe('Claude hooks after the agent changes directory', () => {
  it('delivers pending work and ends the session from a subdirectory', async () => {
    const f = fixture();
    const elsewhere = path.join(f.workspace, 'src');
    mkdirSync(elsewhere);
    const moved = { cwd: elsewhere };
    expect((await sessionStart(f)).code).toBe(0);
    const { socket } = endpoint(f);
    await daemonPid(socket);
    const [session] = await callDaemon(
      'session.list',
      {},
      { socketPath: socket },
    );
    await waitFor('baseline', async () => {
      const history = await callDaemon(
        'history.list',
        {},
        { socketPath: socket },
      );
      return history.length > 0;
    });
    writeFileSync(f.watched, 'changed');
    await waitFor('unread event', async () => {
      const events = await callDaemon(
        'events.list',
        { sessionId: session?.id ?? '', unreadOnly: true },
        { socketPath: socket },
      );
      return events.length === 1;
    });

    const delivered = await hook(f, ['hook', 'deliver'], {
      ...moved,
      hook_event_name: 'UserPromptSubmit',
    });
    expect(delivered.stdout).toContain('additionalContext');

    const ended = await hook(f, ['session', 'end'], {
      ...moved,
      hook_event_name: 'SessionEnd',
    });
    expect(ended.stderr).toContain(`session ${session?.id ?? ''} ended`);
  }, 60_000);
});

/** Events are projected by exact path, so every spelling must store one form. */
describe('session start with an unnormalized workspace path', () => {
  it('registers the normalized path', async () => {
    const f = fixture();
    delete f.env['CLAUDE_PROJECT_DIR'];
    const started = await hook(f, ['session', 'start'], {
      cwd: `${f.workspace}/`,
      hook_event_name: 'SessionStart',
    });
    expect(started.code, started.stderr).toBe(0);
    const { socket } = endpoint(f);
    await daemonPid(socket);
    const sessions = await callDaemon(
      'session.list',
      {},
      { socketPath: socket },
    );
    expect(sessions.map((s) => s.workspacePath)).toEqual([f.workspace]);
  }, 60_000);
});
