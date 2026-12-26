/**
 * Several workspace hosts in one process, as the per-user daemon needs them
 * (002 §10.8). Real sources and databases: fake timers cannot drive the child
 * processes that observe files and run commands.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeTransportRegistry } from './transport-heartbeat.js';
import { WorkspaceHost } from './workspace-host.js';

const WAIT = { timeout: 15_000, interval: 25 };

let root: string;
let running: { host: WorkspaceHost; done: Promise<void> }[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'am-workspace-host-'));
  running = [];
  vi.stubEnv('XDG_DATA_HOME', path.join(root, 'data'));
  vi.stubEnv('CODEX_HOME', path.join(root, 'codex'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  initializeTransportRegistry();
});

afterEach(async () => {
  for (const entry of running) await detach(entry);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function workspace(name: string, watch: string): string {
  const dir = path.join(root, name);
  const monitor = path.join(dir, '.claude', 'monitors', 'watched');
  mkdirSync(monitor, { recursive: true });
  writeFileSync(
    path.join(monitor, 'MONITOR.md'),
    `---\nwatch:\n${watch}\nurgency: normal\n---\nLook at it.\n`,
  );
  return dir;
}

const FILE_WATCH = `  type: file-fingerprint\n  globs: ['watched.txt']\n  interval: 1s`;

async function attach(
  dir: string,
  { reapAfterMs = 0, onIdle = (_reason: string): void => undefined } = {},
) {
  const host = await WorkspaceHost.open({
    monitorsDir: path.join(dir, '.claude', 'monitors'),
    workspacePath: dir,
    pollMs: 50,
    socketPath: path.join(root, 'daemon.sock'),
    reapAfterMs,
    dbPath: path.join(dir, 'agentmon.db'),
    onIdle,
  });
  const entry = { host, done: host.run() };
  running.push(entry);
  return entry;
}

async function detach(entry: (typeof running)[number]): Promise<void> {
  entry.host.stop();
  await entry.done;
  await entry.host.close();
}

const observed = (host: WorkspaceHost) =>
  host.runtime.listObservationHistory({ monitorId: 'watched' }).length;
const events = (host: WorkspaceHost) => host.runtime.listEvents({});

function openSession(host: WorkspaceHost, dir: string) {
  return host.runtime.openSession({
    adapter: 'claude-code',
    hostSessionId: `session-${path.basename(dir)}`,
    agentIdentity: 'claude',
    workspacePath: dir,
    hookStatePath: path.join(dir, 'hook-state.json'),
  });
}

describe('workspace hosts sharing one process (002 §10.8)', () => {
  it('keeps one workspace ticking while an observation in another is stuck', async () => {
    const started = path.join(root, 'started');
    const release = path.join(root, 'release');
    const script = `touch "${started}"; while [ ! -e "${release}" ]; do sleep 0.05; done; echo done`;
    const slowDir = workspace(
      'slow',
      `  type: command-poll\n  command: ['sh', '-c', '${script}']\n  interval: 1s`,
    );
    const quickDir = workspace('quick', FILE_WATCH);
    writeFileSync(path.join(quickDir, 'watched.txt'), 'one');

    const slow = await attach(slowDir);
    await vi.waitFor(() => {
      expect(existsSync(started)).toBe(true);
    }, WAIT);
    const quick = await attach(quickDir);
    openSession(quick.host, quickDir);
    await vi.waitFor(() => {
      expect(observed(quick.host)).toBeGreaterThan(0);
    }, WAIT);
    writeFileSync(path.join(quickDir, 'watched.txt'), 'two');
    await vi.waitFor(() => {
      expect(events(quick.host)).toHaveLength(1);
    }, WAIT);

    // The other workspace is still inside its first observation, and nothing
    // of this one reached its database.
    expect(observed(slow.host)).toBe(0);
    expect(events(slow.host)).toEqual([]);
    expect(slow.host.runtime.listSessions()).toEqual([]);

    writeFileSync(release, '');
    await vi.waitFor(() => {
      expect(observed(slow.host)).toBeGreaterThan(0);
    }, WAIT);
  }, 60_000);

  it('detaches one workspace while another runs, and resumes it from its database', async () => {
    const goneDir = workspace('gone', FILE_WATCH);
    const keptDir = workspace('kept', FILE_WATCH);
    for (const dir of [goneDir, keptDir])
      writeFileSync(path.join(dir, 'watched.txt'), 'one');
    const gone = await attach(goneDir);
    const kept = await attach(keptDir);
    const session = openSession(gone.host, goneDir);
    await vi.waitFor(() => {
      expect(observed(gone.host)).toBeGreaterThan(0);
      expect(observed(kept.host)).toBeGreaterThan(0);
    }, WAIT);

    await detach(gone);
    expect(() => gone.host.runtime.listSessions()).toThrow(/not open/);
    writeFileSync(path.join(goneDir, 'watched.txt'), 'two');
    writeFileSync(path.join(keptDir, 'watched.txt'), 'two');
    await vi.waitFor(() => {
      expect(events(kept.host)).toHaveLength(1);
    }, WAIT);

    // The change made while detached is reported to the same session.
    const back = await attach(goneDir);
    await vi.waitFor(() => {
      expect(
        back.host.runtime.listEvents({
          sessionId: session.id,
          unreadOnly: true,
        }),
      ).toHaveLength(1);
    }, WAIT);
    expect(events(kept.host)).toHaveLength(1);
  }, 60_000);

  it('reports only the idle workspace and leaves stopping it to the owner', async () => {
    const idleReasons: string[] = [];
    const busyReasons: string[] = [];
    const idleDir = workspace('idle', FILE_WATCH);
    const busyDir = workspace('busy', FILE_WATCH);
    const busy = await attach(busyDir, {
      reapAfterMs: 1,
      onIdle: (reason) => busyReasons.push(reason),
    });
    openSession(busy.host, busyDir);
    const idle = await attach(idleDir, {
      reapAfterMs: 1,
      onIdle: (reason) => idleReasons.push(reason),
    });
    // An ended session makes the idle window start without the boot grace.
    idle.host.runtime.closeSession(openSession(idle.host, idleDir).id);

    await vi.waitFor(() => {
      expect(idleReasons.length).toBeGreaterThan(1);
    }, WAIT);
    expect(idleReasons[0]).toContain('idle reap: no active session');
    expect(busyReasons).toEqual([]);
  }, 60_000);
});
