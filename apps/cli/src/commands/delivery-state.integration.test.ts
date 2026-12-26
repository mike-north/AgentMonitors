/**
 * Delivery state and delivery content through the built CLI and a live daemon
 * (issue #856).
 *
 * @see ../../../../docs/specs/005-cli-reference.md §11
 * @see ../../../../docs/specs/006-agent-integration.md §5.2.1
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeLocalState } from '../local-state.js';

/** Nx completes the package build before this suite consumes the shared bundle. */
const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');

let root: string;
let monitors: string;
let socketPath: string;
let env: NodeJS.ProcessEnv;
let daemon: ChildProcess | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'am-state-')));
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
});

afterEach(async () => {
  const child = daemon;
  daemon = undefined;
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await exited;
  }
  rmSync(root, { recursive: true, force: true });
});

/** Run the built CLI and require success. */
function run(
  args: string[],
  input = '',
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [cli, ...args],
      { cwd: root, env, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${args.join(' ')}: ${stderr}`));
        else resolve({ stdout: stdout.trim(), stderr });
      },
    );
    child.stdin?.end(input);
  });
}

function monitor(id: string, urgency: string): void {
  writeFileSync(path.join(root, `${id}.txt`), 'alpha\n');
  mkdirSync(path.join(monitors, id), { recursive: true });
  writeFileSync(
    path.join(monitors, id, 'MONITOR.md'),
    [
      '---',
      'watch:',
      '  type: command-poll',
      `  command: ['cat', '${id}.txt']`,
      "  interval: '1s'",
      `urgency: ${urgency}`,
      '---',
      'Inspect.',
      '',
    ].join('\n'),
  );
}

/** Evaluate every monitor once, ignoring cadence and notify holds. */
async function tick(): Promise<void> {
  await run(['daemon', 'once', monitors, '--workspace', root, '--force']);
}

function openSession(): Promise<string> {
  return run([
    'session',
    'open',
    '--host-session-id',
    'host-1',
    '--format',
    'id',
  ]).then((result) => result.stdout);
}

async function startDaemon(): Promise<void> {
  daemon = spawn(process.execPath, [cli, 'daemon', 'run', monitors], {
    cwd: root,
    env: { ...env, AGENTMONITORS_SOCKET: socketPath },
    stdio: 'ignore',
  });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = await run(['daemon', 'status', '--socket', socketPath]);
    if (status.stdout.includes('Daemon running: yes')) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('daemon did not start');
}

function deliver(): Promise<{ stdout: string; stderr: string }> {
  return run(
    ['hook', 'deliver', '--debug'],
    JSON.stringify({
      session_id: 'host-1',
      cwd: root,
      hook_event_name: 'UserPromptSubmit',
    }),
  );
}

function unread(sessionId: string): Promise<string> {
  return run([
    'events',
    'list',
    '--session',
    sessionId,
    '--unread',
    '--format',
    'text',
  ]).then((result) => result.stdout);
}

/** Run a command exactly as a delivery displayed it, through a real shell. */
function runDisplayed(
  command: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const bin = path.join(root, 'test-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    path.join(bin, 'agentmonitors'),
    `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`,
    { mode: 0o755 },
  );
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: root,
      env: {
        ...env,
        PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout: stdout.trim(), stderr });
    });
  });
}

describe('delivery state (issue #856)', () => {
  it('diagnoses the emitting run consistently and acknowledges every unread row', async () => {
    monitor('val', 'normal');
    const sessionId = await openSession();
    await tick();
    for (const value of ['bravo\n', 'alpha\n']) {
      writeFileSync(path.join(root, 'val.txt'), value);
      await tick();
    }
    await startDaemon();

    const emitted = await deliver();
    expect(emitted.stdout).toContain('Monitored changes are pending');
    expect(emitted.stderr).toContain('stdout: emitted hook wire JSON');
    expect(emitted.stderr).toContain('no held events');
    expect(emitted.stderr).not.toContain('already claimed');

    // A later run emits nothing, and there the hold is the true explanation.
    const held = await deliver();
    expect(held.stdout).toBe('');
    expect(held.stderr).toContain('held (normal, no-new-work)');

    // The net-suppressed `bravo` row is listed alongside the delivered one.
    expect((await unread(sessionId)).split('\n')).toHaveLength(2);
    const ack = await run(['events', 'ack', '--session', sessionId]);
    expect(ack.stdout).toBe('Acknowledged 2 events.');
    expect(await unread(sessionId)).toBe('No events found.');
  });

  // 006 §5.1.1: following the reminder must not acknowledge an event that
  // arrived after the recipient listed its work (issue #910).
  it('leaves an event that arrived after the listing unread when the reminder is followed', async () => {
    monitor('val', 'normal');
    await openSession();
    await tick();
    writeFileSync(path.join(root, 'val.txt'), 'bravo\n');
    await tick();
    await startDaemon();

    const wire = JSON.parse((await deliver()).stdout) as {
      hookSpecificOutput: { additionalContext: string };
    };
    const context = wire.hookSpecificOutput.additionalContext;
    const list = /`(agentmonitors events list [^`]+)`/.exec(context)?.[1];
    const ack = /`(agentmonitors events ack [^`]+)`/.exec(context)?.[1];
    if (!list || !ack) throw new Error(`Commands missing from: ${context}`);

    const listIds = async (): Promise<string[]> => {
      const listed = await runDisplayed(`${list} --format id`);
      expect(listed.code, listed.stderr).toBe(0);
      return listed.stdout.split('\n').filter(Boolean);
    };
    const seen = await listIds();
    expect(seen).toHaveLength(1);

    writeFileSync(path.join(root, 'val.txt'), 'charlie\n');
    let current = seen;
    for (let attempt = 0; attempt < 100 && current.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      current = await listIds();
    }
    expect(current).toHaveLength(2);

    // Pasted without filling in the ids, the command acknowledges nothing.
    expect((await runDisplayed(ack)).code).not.toBe(0);
    expect(await listIds()).toEqual(current);

    const acked = await runDisplayed(ack.replace('<ids>', seen.join(',')));
    expect(acked.code, acked.stderr).toBe(0);
    expect(acked.stdout).toBe('Acknowledged 1 event.');
    expect(await listIds()).toEqual(current.filter((id) => !seen.includes(id)));
  }, 60_000);

  it('shows the new value on a high delivery that has no diff yet', async () => {
    monitor('status', 'high');
    await openSession();
    await tick();
    writeFileSync(path.join(root, 'status.txt'), 'deploy-failed\n');
    await tick();
    await startDaemon();
    // The claim-time settle window for high urgency is 15s (002 §9.1).
    await new Promise((resolve) => setTimeout(resolve, 16_000));

    const emitted = await deliver();
    expect(emitted.stdout).toContain('New value:\\n| deploy-failed');
  }, 60_000);
});
