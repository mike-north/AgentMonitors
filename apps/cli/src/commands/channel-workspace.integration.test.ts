import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { doctorTestEnv } from '../doctor-environment.test-support.js';
import { writeLocalState } from '../local-state.js';

/**
 * `doctor`'s `channel-workspace` check (005 §15, issue #824), against the
 * heartbeat files that real `channel serve` processes write. Each server takes
 * its workspace from `CLAUDE_PROJECT_DIR`, as the plugin launches it.
 */

const CLI_PATH = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  'dist',
  'index.cjs',
);

const MONITOR = `---
name: Heartbeat
watch:
  type: schedule
  cron: '* * * * *'
  timezone: UTC
urgency: normal
---
This monitor fires on a schedule.
`;

interface Check {
  name: string;
  status: string;
  detail: string;
  remediation: string | null;
}

let root: string;
let home: string;
let repo: string;
let env: NodeJS.ProcessEnv;
let children: ChildProcess[];

/** An enabled workspace with one monitor. */
function monitoredWorkspace(name: string): string {
  const dir = path.join(root, name);
  const monitorDir = path.join(dir, '.claude', 'monitors', 'heartbeat');
  mkdirSync(monitorDir, { recursive: true });
  writeFileSync(path.join(monitorDir, 'MONITOR.md'), MONITOR);
  writeLocalState(dir, { enabled: true, socket: path.join(root, 'am.sock') });
  return dir;
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'am-chws-'));
  home = path.join(root, 'home');
  mkdirSync(home);
  env = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: path.join(root, 'data'),
  };
  // As in a real launch: each workspace resolves its own socket and database.
  delete env['AGENTMONITORS_DB'];
  delete env['AGENTMONITORS_SOCKET'];
  delete env['CLAUDE_PROJECT_DIR'];
  delete env['CLAUDE_CODE_SESSION_ID'];
  children = [];
  repo = monitoredWorkspace('repo');
});

afterEach(async () => {
  await Promise.all(children.map((child) => stop(child, 'SIGKILL')));
  rmSync(root, { recursive: true, force: true });
});

function cli(args: string[], cwd = repo): { stdout: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env: doctorTestEnv(env, args),
      encoding: 'utf-8',
      timeout: 60_000,
    });
    return { stdout, status: 0 };
  } catch (error) {
    const failed = error as { stdout: string; status: number };
    return { stdout: failed.stdout, status: failed.status };
  }
}

async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function registry(): string {
  return path.join(root, 'data', 'agentmonitors', 'transports');
}

function channelRecords(): string[] {
  return existsSync(registry())
    ? readdirSync(registry()).filter(
        (name) => name.startsWith('channel-') && name.endsWith('.json'),
      )
    : [];
}

function stop(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  return new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    child.kill(signal);
  });
}

/** Start a channel server as a session launched from `cwd` does. */
async function channelServe(
  cwd: string,
  hostSessionId: string,
): Promise<ChildProcess> {
  const before = channelRecords().length;
  const child = spawn(process.execPath, [CLI_PATH, 'channel', 'serve'], {
    cwd,
    env: {
      ...env,
      CLAUDE_PROJECT_DIR: cwd,
      CLAUDE_CODE_SESSION_ID: hostSessionId,
    },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  children.push(child);
  await until(() => channelRecords().length > before);
  return child;
}

async function startDaemon(): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [
      CLI_PATH,
      'daemon',
      'run',
      path.join(repo, '.claude', 'monitors'),
      '--workspace',
      repo,
      '--poll-ms',
      '200',
    ],
    { cwd: repo, env, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  children.push(child);
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  await until(() => stdout.includes('AgentMon daemon listening'));
  return child;
}

function openSession(hostSessionId: string): string {
  const opened = cli([
    'session',
    'open',
    '--host-session-id',
    hostSessionId,
    '--workspace',
    repo,
    '--format',
    'json',
  ]);
  expect(opened.status).toBe(0);
  return (JSON.parse(opened.stdout) as { id: string }).id;
}

function doctor(workspace: string): { checks: Check[]; status: number } {
  const result = cli(
    ['doctor', '--workspace', workspace, '--format', 'json'],
    workspace,
  );
  return {
    checks: (JSON.parse(result.stdout) as { checks: Check[] }).checks,
    status: result.status,
  };
}

const channelWorkspace = (checks: Check[]): Check | undefined =>
  checks.find((check) => check.name === 'channel-workspace');

describe('doctor channel-workspace check (issue #824)', () => {
  it('warns, without failing, about a channel launched from $HOME', async () => {
    cli(['daemon', 'once', path.join(repo, '.claude', 'monitors')]);
    await channelServe(home, 'from-home');

    const result = doctor(repo);

    const check = channelWorkspace(result.checks);
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain(`bound to workspace "${home}"`);
    expect(check?.detail).toContain('your home directory');
    expect(check?.detail).toContain('has no enabled project');
    expect(check?.detail).toContain('has no monitors');
    expect(check?.remediation).toContain('relaunch it from the workspace');
    expect(check?.remediation).toContain('agentmonitors init --enable-only');
    expect(result.status).toBe(0);
  }, 30_000);

  it('fails in the workspace the channel is bound to', async () => {
    await channelServe(home, 'from-home');

    const result = doctor(home);

    expect(channelWorkspace(result.checks)).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining(`bound to workspace "${home}"`),
    });
    expect(result.status).toBe(1);
  }, 30_000);

  it("fails when this workspace's own session has its channel bound elsewhere", async () => {
    await startDaemon();
    openSession('lead');
    await channelServe(home, 'lead');

    const result = doctor(repo);

    expect(channelWorkspace(result.checks)).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('session lead'),
    });
    expect(result.status).toBe(1);
  }, 30_000);

  /** Declare an ephemeral monitor, which needs no definition file. */
  function declareWatch(sessionId: string): void {
    const declared = cli([
      'watch',
      'declare',
      'schedule',
      '--session',
      sessionId,
      '--scope',
      JSON.stringify({ cron: '* * * * *', timezone: 'UTC' }),
    ]);
    expect(declared.status).toBe(0);
  }

  it('only warns, and exits 0, for an enabled workspace whose monitors directory is empty', async () => {
    const monitors = path.join(repo, '.claude', 'monitors');
    rmSync(monitors, { recursive: true });
    mkdirSync(monitors);
    await channelServe(repo, 'lead');

    const result = doctor(repo);

    expect(channelWorkspace(result.checks)).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('which has no monitors.'),
      remediation: expect.stringContaining('agentmonitors init <name>'),
    });
    expect(result.status).toBe(0);
  }, 30_000);

  it('counts an ephemeral monitor declared on the running daemon', async () => {
    rmSync(path.join(repo, '.claude', 'monitors'), { recursive: true });
    await startDaemon();
    const sessionId = openSession('lead');
    await channelServe(repo, 'lead');
    expect(channelWorkspace(doctor(repo).checks)?.status).toBe('warn');

    declareWatch(sessionId);

    expect(channelWorkspace(doctor(repo).checks)).toBeUndefined();
  }, 30_000);

  it('reads ephemeral monitors from the store when the daemon is stopped', async () => {
    rmSync(path.join(repo, '.claude', 'monitors'), { recursive: true });
    const daemon = await startDaemon();
    declareWatch(openSession('lead'));
    await channelServe(repo, 'lead');
    await stop(daemon, 'SIGTERM');

    const result = doctor(repo);

    expect(result.checks).toContainEqual(
      expect.objectContaining({ name: 'daemon-reachable', status: 'fail' }),
    );
    expect(channelWorkspace(result.checks)).toBeUndefined();
  }, 30_000);

  it('matches a workspace diagnosed through a symlink', async () => {
    const link = path.join(root, 'home-link');
    symlinkSync(home, link);
    await channelServe(home, 'from-home');

    const result = doctor(link);

    expect(channelWorkspace(result.checks)?.status).toBe('fail');
    expect(result.status).toBe(1);
  }, 30_000);

  it('ignores a channel whose writer is dead or whose lease has lapsed', async () => {
    const server = await channelServe(home, 'from-home');
    await stop(server, 'SIGKILL');
    const [name] = channelRecords();
    const file = path.join(registry(), name ?? '');
    const record = JSON.parse(readFileSync(file, 'utf-8')) as object;

    // Dead writer, lease still running.
    expect(channelWorkspace(doctor(home).checks)).toBeUndefined();

    // Live pid, lapsed lease.
    writeFileSync(
      file,
      JSON.stringify({
        ...record,
        pid: process.pid,
        updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
      }),
    );
    expect(channelWorkspace(doctor(home).checks)).toBeUndefined();

    // The same record with a fresh lease is reported, so both cases above bite.
    writeFileSync(
      file,
      JSON.stringify({
        ...record,
        pid: process.pid,
        updatedAt: new Date().toISOString(),
      }),
    );
    expect(channelWorkspace(doctor(home).checks)?.status).toBe('fail');
  }, 30_000);

  it('reports other projects alongside a failing channel', async () => {
    const other = path.join(root, 'bare');
    mkdirSync(other);
    await channelServe(home, 'from-home');
    await channelServe(other, 'elsewhere');

    const check = channelWorkspace(doctor(home).checks);

    expect(check?.status).toBe('fail');
    expect(check?.detail).toContain(`bound to workspace "${home}"`);
    expect(check?.detail).toContain(`Warning: A channel server`);
    expect(check?.detail).toContain(`bound to workspace "${other}"`);
    expect(check?.remediation).toContain(other);
  }, 30_000);

  it('says nothing about healthy channels, here or in another project', async () => {
    await startDaemon();
    openSession('lead');
    await channelServe(repo, 'lead');
    await channelServe(monitoredWorkspace('other'), 'elsewhere');

    const result = doctor(repo);

    expect(channelWorkspace(result.checks)).toBeUndefined();
    expect(result.checks).toContainEqual(
      expect.objectContaining({ name: 'transport:channel', status: 'pass' }),
    );
  }, 30_000);
});

describe('channel serve workspace spelling (issue #877)', () => {
  it('registers its session under the normalized path', async () => {
    await startDaemon();
    await channelServe(`${repo}/`, 'lead');

    const workspaces = (): (string | undefined)[] => {
      const listed = cli(['session', 'list', '--format', 'json']);
      return (JSON.parse(listed.stdout) as { workspacePath?: string }[]).map(
        (session) => session.workspacePath,
      );
    };
    await until(() => workspaces().length > 0);

    expect(workspaces()).toEqual([repo]);
  }, 30_000);
});
