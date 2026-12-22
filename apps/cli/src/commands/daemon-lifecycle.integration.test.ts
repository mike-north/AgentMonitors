/**
 * Daemon lifecycle as a first-time user meets it: enabling a project that
 * already has a daemon, stopping nothing, and asking for an interval shorter
 * than the daemon polls. Drives the built CLI with an isolated HOME, so the
 * global socket and database belong to the case.
 *
 * @see ../../../../docs/specs/005-cli-reference.md §9
 */
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { callDaemon, daemonAvailable } from '../daemon-ipc.js';
import { cliEntry } from '../detached-spawn.js';
import { workspaceHash } from '../workspace-paths.js';

interface Project {
  root: string;
  dir: string;
  env: NodeJS.ProcessEnv;
  globalSocket: string;
  workspaceSocket: string;
}

const projects: Project[] = [];
const pids: number[] = [];

function makeProject(): Project {
  const root = mkdtempSync(path.join(tmpdir(), 'am857-'));
  const dir = path.join(root, 'p');
  const data = path.join(root, 'd');
  mkdirSync(path.join(dir, '.claude', 'monitors'), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: path.join(root, 'h'),
    XDG_DATA_HOME: data,
  };
  delete env['AGENTMONITORS_DB'];
  delete env['AGENTMONITORS_SOCKET'];
  delete env['CLAUDE_PROJECT_DIR'];
  const project: Project = {
    root,
    dir,
    env,
    // The global socket sits beside the global database, under HOME.
    globalSocket: path.join(
      root,
      'h',
      '.local',
      'share',
      'agentmonitors',
      'agentmonitors.sock',
    ),
    workspaceSocket: path.join(
      data,
      'agentmonitors',
      'workspaces',
      workspaceHash(dir),
      'agentmonitors.sock',
    ),
  };
  projects.push(project);
  return project;
}

function run(project: Project, args: string[]) {
  const result = spawnSync('node', [cliEntry(), ...args], {
    cwd: project.dir,
    env: project.env,
    encoding: 'utf-8',
    timeout: 60_000,
  });
  const pid = /pid:\s+(\d+)/.exec(result.stdout)?.[1];
  if (args.includes('--detach') && pid) pids.push(Number(pid));
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.status,
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(done: () => boolean | Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

afterEach(async () => {
  for (const project of projects) {
    for (const socketPath of [project.globalSocket, project.workspaceSocket]) {
      try {
        await callDaemon('stop', {}, { socketPath });
      } catch {
        // nothing listens there
      }
    }
  }
  for (const pid of pids.splice(0)) {
    if (await until(() => !isAlive(pid))) continue;
    process.kill(pid, 'SIGKILL');
  }
  for (const project of projects.splice(0)) {
    rmSync(project.root, { recursive: true, force: true });
  }
}, 60_000);

describe('enabling a project with a running daemon (issue #857)', () => {
  it('names the pre-enable daemon and how to stop it, in init, status and stop', async () => {
    const project = makeProject();
    expect(run(project, ['daemon', 'run', '--detach']).exitCode).toBe(0);

    const stopCommand = `agentmonitors daemon stop --socket '${project.globalSocket}'`;
    const init = run(project, ['init', '--enable-only']);
    expect(init.exitCode).toBe(0);
    expect(init.stdout).toContain(`(pid ${String(pids[0])})`);
    expect(init.stdout).toContain(stopCommand);

    const status = run(project, ['daemon', 'status']);
    expect(status.stdout).toContain('Daemon running: no');
    expect(status.stdout).toContain(stopCommand);
    const json = run(project, ['daemon', 'status', '--format', 'json']);
    expect(JSON.parse(json.stdout)).toMatchObject({
      running: false,
      preEnableDaemon: { socketPath: project.globalSocket, pid: pids[0] },
    });

    const stop = run(project, ['daemon', 'stop']);
    expect(stop.stdout).toContain(
      `No daemon running at ${project.workspaceSocket}.\n`,
    );
    expect(stop.stdout).not.toContain('No daemon running.\n');
    expect(stop.stdout).toContain(stopCommand);
    expect(stop.exitCode).toBe(1);
    expect(await daemonAvailable(project.globalSocket)).toBe(true);

    // Starting a second daemon for the project is announced, not silent.
    const second = run(project, ['daemon', 'run', '--detach']);
    expect(second.stderr).toContain(stopCommand);
    expect(run(project, ['daemon', 'stop']).stdout).toContain(
      'AgentMon daemon stopping.',
    );

    // The printed command works.
    const byName = run(project, [
      'daemon',
      'stop',
      '--socket',
      project.globalSocket,
    ]);
    expect(byName.exitCode).toBe(0);
    expect(await until(() => !isAlive(pids[0] ?? 0))).toBe(true);
    expect(run(project, ['daemon', 'status']).stdout).not.toContain('Warning');
  }, 90_000);

  it('refuses to start a second daemon on the database the first has open', async () => {
    const project = makeProject();
    const data = path.join(project.root, 'db');
    project.env['AGENTMONITORS_DB'] = path.join(data, 'shared.db');
    project.globalSocket = path.join(data, 'agentmonitors.sock');
    expect(run(project, ['daemon', 'run', '--detach']).exitCode).toBe(0);
    expect(run(project, ['init', '--enable-only']).exitCode).toBe(0);

    for (const args of [[], ['--detach']]) {
      const second = run(project, ['daemon', 'run', ...args]);
      expect(second.exitCode).toBe(1);
      expect(second.stderr).toContain('already has this database open');
      expect(second.stderr).toContain(
        `agentmonitors daemon stop --socket '${project.globalSocket}'`,
      );
    }
    expect(await daemonAvailable(project.workspaceSocket)).toBe(false);
  }, 90_000);

  it('says nothing about a global daemon that serves another workspace', () => {
    const project = makeProject();
    const other = path.join(project.root, 'other');
    mkdirSync(other);
    expect(
      run(project, ['daemon', 'run', '--detach', '--workspace', other])
        .exitCode,
    ).toBe(0);

    expect(run(project, ['init', '--enable-only']).stdout).not.toContain(
      'Warning',
    );
    const stop = run(project, ['daemon', 'stop']);
    expect(stop.stdout).toBe('No daemon running.\n');
    expect(stop.exitCode).toBe(0);
  }, 90_000);
});

describe('daemon stop with nothing running (issue #857)', () => {
  it('says so and exits 0, for an absent and a stale socket', () => {
    const project = makeProject();
    const stale = path.join(project.root, 'stale.sock');
    writeFileSync(stale, '');
    for (const args of [[], ['--socket', stale]]) {
      const stop = run(project, ['daemon', 'stop', ...args]);
      expect(stop).toEqual({
        stdout: 'No daemon running.\n',
        stderr: '',
        exitCode: 0,
      });
    }
  });
});

describe('an interval shorter than the daemon poll (issue #857)', () => {
  it('is reported at start and by doctor, with a matching next-due', async () => {
    const project = makeProject();
    for (const [id, interval] of [
      ['fast', '5s'],
      ['mid', '45s'],
      ['slow', '10m'],
    ]) {
      writeFileSync(
        path.join(project.dir, '.claude', 'monitors', `${String(id)}.md`),
        `---\nname: ${String(id)}\nurgency: normal\nwatch:\n  type: command-poll\n  command: ['true']\n  interval: ${String(interval)}\n---\nReview.\n`,
      );
    }
    expect(run(project, ['init', '--enable-only']).exitCode).toBe(0);

    const started = run(project, [
      'daemon',
      'run',
      '--detach',
      '--reap-after-ms',
      '0',
    ]);
    expect(started.exitCode).toBe(0);
    expect(started.stdout).toContain(
      'monitor "fast" has an interval of 5s, but this daemon polls every 30s, so it is observed every 30s',
    );
    expect(started.stdout).toContain(
      'monitor "mid" has an interval of 45s, but this daemon polls every 30s, so it is observed every 60s',
    );
    // One restart command for both, at the shortest interval.
    expect(started.stdout.match(/--poll-ms \d+/g)).toEqual(['--poll-ms 5000']);
    expect(started.stdout).toContain(
      '`agentmonitors daemon run --detach --poll-ms 5000 --reap-after-ms 0`',
    );
    expect(started.stdout).not.toContain('"slow"');
    // The daemon's own output says it too, for a foreground run.
    const log = /log:\s+(\S+)/.exec(started.stdout)?.[1] ?? '';
    expect(
      await until(() =>
        readFileSync(log, 'utf-8').includes('monitor "fast" has an interval'),
      ),
    ).toBe(true);

    interface Rollup {
      id: string;
      cadence: string;
      lastObservedAt: string | null;
      nextDueAt: string | null;
    }
    let fast: Rollup | undefined;
    expect(
      await until(() => {
        const { stdout } = run(project, ['doctor', '--format', 'json']);
        fast = (JSON.parse(stdout) as { monitors: Rollup[] }).monitors.find(
          ({ id }) => id === 'fast',
        );
        return Boolean(fast?.lastObservedAt);
      }),
    ).toBe(true);
    expect(fast?.cadence).toContain('effective every 30s');
    expect(fast?.cadence).toContain(
      'agentmonitors daemon run --detach --poll-ms 5000 --reap-after-ms 0',
    );
    const wait =
      Date.parse(fast?.nextDueAt ?? '') -
      Date.parse(fast?.lastObservedAt ?? '');
    expect(wait).toBeGreaterThan(25_000);
    expect(wait).toBeLessThanOrEqual(31_000);
  }, 90_000);
});
