/**
 * Which workspace a command acts on: from a subdirectory, across directories
 * that share a daemon, and for events recorded before enabling (issue #903).
 * Every case drives the built CLI.
 *
 * @see ../../../../docs/specs/005-cli-reference.md §1
 */
import { execFile, execFileSync } from 'node:child_process';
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/** Nx completes the package build before this suite consumes the shared bundle. */
const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
const execute = promisify(execFile);

let root: string;
let env: NodeJS.ProcessEnv;
/** Pids this file's daemons printed; only these are ever signalled. */
let daemonPids: number[] = [];

beforeEach(() => {
  // Short prefix: the derived sockets must fit the AF_UNIX path limit.
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'am-ws-')));
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        key !== 'AGENTMONITORS_DB' &&
        key !== 'AGENTMONITORS_SOCKET' &&
        key !== 'CLAUDE_PROJECT_DIR',
    ),
  );
  env = { ...inherited, HOME: root, XDG_DATA_HOME: path.join(root, 'data') };
});

afterEach(() => {
  for (const pid of daemonPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already stopped by the test.
    }
  }
  daemonPids = [];
  rmSync(root, { recursive: true, force: true });
});

async function agentmonitors(cwd: string, ...args: string[]) {
  try {
    const { stdout, stderr } = await execute(process.execPath, [cli, ...args], {
      cwd,
      env,
      encoding: 'utf8',
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failure = error as {
      code: number;
      stdout: string;
      stderr: string;
    };
    return {
      status: failure.code,
      stdout: failure.stdout,
      stderr: failure.stderr,
    };
  }
}

async function succeed(cwd: string, ...args: string[]): Promise<string> {
  const result = await agentmonitors(cwd, ...args);
  expect(result.stderr + result.stdout).not.toContain('Error:');
  expect(result.status).toBe(0);
  return result.stdout;
}

function directory(...parts: string[]): string {
  const target = path.join(root, ...parts);
  mkdirSync(target, { recursive: true });
  return target;
}

async function startDaemon(cwd: string): Promise<void> {
  const stdout = await succeed(
    cwd,
    'daemon',
    'run',
    '--detach',
    '--reap-after-ms',
    '0',
  );
  const pid = /pid:\s+(\d+)/.exec(stdout)?.[1];
  expect(pid).toBeDefined();
  daemonPids.push(Number(pid));
}

async function addMonitor(cwd: string): Promise<void> {
  await succeed(cwd, 'init', 'watcher', '--glob', '*.txt');
}

describe('from a subdirectory of an enabled project', () => {
  it("status, doctor, once and stop act on the project's daemon", async () => {
    const project = directory('p');
    const sub = directory('p', 'data');
    execFileSync('git', ['init', '-q', project], { env });
    await succeed(project, 'init', '--enable-only');
    await addMonitor(project);
    await startDaemon(project);

    const status = await succeed(sub, 'daemon', 'status');
    expect(status).toContain('Daemon running: yes');
    expect(status).toContain(`Workspace: ${project}\n`);

    const doctor = await agentmonitors(sub, 'doctor');
    expect(doctor.stdout).toContain(`Workspace: ${project}`);
    expect(doctor.stdout).toMatch(/✓ daemon-reachable:.*Workspace: /);
    expect(await succeed(sub, 'daemon', 'once', '--force')).toContain(
      'Evaluated 1 monitor(s)',
    );

    const stop = await succeed(sub, 'daemon', 'stop');
    expect(stop).toContain('AgentMon daemon stopping.');
    expect(stop).toContain(`Workspace: ${project}\n`);
  }, 30_000);

  it('refuses a monitors directory that only exists from the project root', async () => {
    const project = directory('p');
    const sub = directory('p', 'data');
    await succeed(project, 'init', '--enable-only');
    await addMonitor(project);

    for (const args of [['once'], ['run', '--detach']]) {
      const refused = await agentmonitors(
        sub,
        'daemon',
        ...args,
        '.claude/monitors',
      );
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(`The workspace here is ${project}`);
    }
    // Nothing took over the project's socket.
    expect(await succeed(project, 'daemon', 'status')).toContain(
      'Daemon running: no',
    );
    expect(
      await succeed(sub, 'daemon', 'once', '../.claude/monitors', '--force'),
    ).toContain('Evaluated 1 monitor(s)');
  }, 30_000);

  it('leaves the hook payload cwd as the workspace of session start', async () => {
    const project = directory('p');
    const sub = directory('p', 'data');
    await succeed(project, 'init', '--enable-only');
    const hook = execute(process.execPath, [cli, 'session', 'start'], {
      cwd: sub,
      env,
    });
    hook.child.stdin?.end(JSON.stringify({ session_id: 'h', cwd: sub }));
    await hook;
    // The subdirectory is not enabled, so the hook registered nothing.
    expect(await succeed(project, 'session', 'list')).not.toContain(sub);
  });

  it('lets an explicit --workspace win over the walk', async () => {
    const project = directory('p');
    const sub = directory('p', 'data');
    await succeed(project, 'init', '--enable-only');
    const report = await agentmonitors(sub, 'doctor', '--workspace', sub);
    expect(report.stdout).toContain(`Workspace: ${sub}`);
    expect(report.stdout).toContain('✗ project-enabled');
  });
});

describe('two unenabled directories sharing one daemon', () => {
  it('status and doctor name the workspace it serves, and stop refuses', async () => {
    const served = directory('r2');
    const other = directory('r3');
    await addMonitor(served);
    await addMonitor(other);
    await startDaemon(served);
    const elsewhere = `Workspace: ${served} (not this workspace: ${other})`;

    expect(await succeed(other, 'daemon', 'status')).toContain(elsewhere);
    expect(
      JSON.parse(
        await succeed(other, 'daemon', 'status', '--format', 'json'),
      ) as unknown,
    ).toMatchObject({
      workspacePath: served,
      currentWorkspacePath: other,
      servesCurrentWorkspace: false,
    });
    const doctor = await agentmonitors(other, 'doctor');
    expect(doctor.stdout).not.toContain('✓ daemon-reachable');
    expect(doctor.stdout).toContain(elsewhere);
    // The daemon that answers will never observe this monitor.
    expect(doctor.stdout).toContain(
      'pending first observation (the running daemon serves another workspace)',
    );
    expect(doctor.stdout).toContain('1 check(s) failed (project-enabled)');
    expect(doctor.stdout).toContain('agentmonitors daemon stop --socket ');
    const refused = await agentmonitors(other, 'daemon', 'stop');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(
      `it serves ${served}, not this workspace (${other})`,
    );
    expect(await succeed(served, 'daemon', 'status')).toContain(
      'Daemon running: yes',
    );
    const socket = /--socket (\S+?)`/.exec(refused.stderr)?.[1] ?? '';

    // Enabled, but pointed at the other daemon and its store: no check fails,
    // yet nothing is watched here.
    await succeed(other, 'init', '--enable-only');
    env['AGENTMONITORS_DB'] = path.join(
      root,
      '.local/share/agentmonitors/inbox.db',
    );
    const misdirected = await succeed(other, 'doctor', '--socket', socket);
    expect(misdirected.trimEnd().split('\n').at(-1)).toContain(
      'the running daemon serves another workspace',
    );
    expect(
      await succeed(other, 'daemon', 'stop', '--socket', socket),
    ).toContain(elsewhere);
  }, 30_000);
});

describe('events recorded before a directory was enabled', () => {
  const NOTE = 'recorded for this directory before it was enabled';

  async function recordEvents(workspace: string): Promise<void> {
    await succeed(workspace, 'daemon', 'once', '--force');
    writeFileSync(path.join(workspace, 'f.txt'), 'x\n');
    await succeed(workspace, 'daemon', 'once', '--force');
  }

  /** Run the command `init` printed, exactly as a shell would. */
  function runPrinted(cwd: string, output: string): string {
    const line = output
      .split('\n')
      .find((candidate) => candidate.startsWith('  AGENTMONITORS_DB='));
    expect(line).toBeDefined();
    const command = (line ?? '').replace(
      ' agentmonitors ',
      ` '${process.execPath}' '${cli}' `,
    );
    return execFileSync('/bin/sh', ['-c', command], {
      cwd,
      env,
      encoding: 'utf8',
    });
  }

  it('init --enable-only and a later bare init say where they are', async () => {
    const workspace = directory('p');
    await addMonitor(workspace);
    await succeed(workspace, 'session', 'open', '--host-session-id', 'h');
    await recordEvents(workspace);

    const enabled = await succeed(workspace, 'init', '--enable-only');
    expect(enabled).toContain(`1 event(s) ${NOTE}`);
    expect(runPrinted(workspace, enabled)).toContain('f.txt');
    expect(await succeed(workspace, 'init')).toContain(NOTE);

    // The project's own daemon reads another store; the command still works.
    await startDaemon(workspace);
    expect(runPrinted(workspace, enabled)).toContain('f.txt');

    // Another directory has nothing in the shared store.
    const other = directory('q');
    expect(await succeed(other, 'init', '--enable-only')).not.toContain(NOTE);
  }, 30_000);

  it('points at the workspace listing when no session holds them', async () => {
    const workspace = directory('p');
    await addMonitor(workspace);
    await recordEvents(workspace);

    const enabled = await succeed(workspace, 'init', '--enable-only');
    expect(enabled).not.toContain('--session');
    expect(runPrinted(workspace, enabled)).toContain('f.txt');
    await startDaemon(workspace);
    expect(runPrinted(workspace, enabled)).toContain('f.txt');
  }, 30_000);
});
