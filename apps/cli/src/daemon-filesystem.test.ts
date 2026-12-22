import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import timers from 'node:timers';
import type { MonitorFileAccess } from '@agentmonitors/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonFilesystem,
  HELPER_STARTUP_MS,
  SOURCE_OBSERVE_INACTIVITY_MS,
} from './daemon-filesystem.js';
import { isolatedFileFingerprint } from './sources.js';

vi.mock('node:child_process', () => ({ fork: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof fs>()),
}));
vi.mock('node:timers', () => ({
  default: { setTimeout: vi.fn(), clearTimeout: vi.fn() },
}));

class Child extends EventEmitter {
  pid = 20_000;
  connected = true;
  exitCode = null;
  signalCode = null;
  send = vi.fn();
  unref = vi.fn();
  kill = vi.fn(() => true);
  disconnect = vi.fn(() => {
    this.connected = false;
  });
}

const directory = (name: string) =>
  path.join(tmpdir(), 'am-pool-fixture', name);
const emptyScan = { monitors: [], errors: [], duplicateIds: [] };

describe('daemon filesystem lookup pool', () => {
  let boundary: DaemonFilesystem;
  let files: MonitorFileAccess;
  let children: Child[];
  // Helpers announce themselves as soon as they are spawned, unless a case
  // controls when they start.
  let announceStart: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(timers.setTimeout).mockImplementation(globalThis.setTimeout);
    vi.mocked(timers.clearTimeout).mockImplementation(globalThis.clearTimeout);
    children = [];
    announceStart = true;
    vi.mocked(fork)
      .mockReset()
      .mockImplementation(() => {
        const child = new Child();
        children.push(child);
        if (announceStart)
          void Promise.resolve().then(() =>
            child.emit('message', { started: true }),
          );
        return child as unknown as ReturnType<typeof fork>;
      });
    boundary = new DaemonFilesystem();
    files = boundary;
  });

  afterEach(() => {
    boundary.close();
    vi.useRealTimers();
  });

  it.skipIf(process.platform !== 'linux')(
    'scans an unrelated directory while a child for a sibling symlink remains unreaped',
    async () => {
      const root = fs.mkdtempSync(path.join(tmpdir(), 'am-mount-fixture-'));
      const localMount = path.join(root, 'local');
      const remoteMount = path.join(root, 'remote');
      const alias = path.join(localMount, 'alias');
      const healthy = path.join(localMount, 'healthy');
      fs.mkdirSync(healthy, { recursive: true });
      fs.mkdirSync(remoteMount);
      fs.symlinkSync(remoteMount, alias, 'dir');
      const readFile = fs.readFileSync;
      const mounts = vi
        .spyOn(fs, 'readFileSync')
        .mockImplementation((file, options) =>
          file === '/proc/self/mountinfo'
            ? [
                `10 1 0:91 / ${localMount} rw - ext4 /dev/local rw`,
                `11 1 0:92 / ${remoteMount} rw - nfs remote:/data rw`,
              ].join('\n')
            : readFile(file, options),
        );
      try {
        const failure = expect(files.scan(alias)).rejects.toThrow('timed out');
        await vi.advanceTimersByTimeAsync(1_000);
        await failure;
        expect(children[0]?.kill).toHaveBeenCalledWith('SIGKILL');
        const scan = expect(files.scan(healthy)).resolves.toEqual(emptyScan);
        children[1]?.emit('message', { ok: true, value: [] });
        await scan;
      } finally {
        mounts.mockRestore();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('shares capacity by monitor directory across workspace spellings', async () => {
    const same = directory('shared');
    const stalled = Array.from({ length: 4 }, (_, index) =>
      files
        .scan(same, directory(`caller-${String(index)}`))
        .catch(() => undefined),
    );
    const healthy = files.scan(directory('local'), directory('local'));
    try {
      expect(children).toHaveLength(2);
      expect(children[0]?.send).toHaveBeenCalledTimes(1);
      children[1]?.emit('message', { ok: true, value: [] });
      await expect(healthy).resolves.toEqual(emptyScan);
    } finally {
      boundary.close();
      await Promise.allSettled([...stalled, healthy]);
    }
  });

  it('replaces all four stalled workers while their handles are still unreaped', async () => {
    const stalled = Array.from({ length: 4 }, (_, index) => {
      const dir = directory(`stalled-${String(index)}`);
      return files.scan(dir, dir).catch(() => undefined);
    });
    const healthy = files
      .scan(directory('local'), directory('local'))
      .catch(() => undefined);
    expect(children).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(
      children.slice(0, 4).every((child) => child.kill.mock.calls.length === 1),
    ).toBe(true);
    expect(children).toHaveLength(5);
    children[4]?.emit('message', { ok: true, value: [] });
    await expect(healthy).resolves.toEqual(emptyScan);
    await Promise.all(stalled);
  });

  it('bounds unreaped children and resumes admission when one exits', async () => {
    for (let index = 0; index < 16; index++) {
      const dir = directory(`stalled-${String(index)}`);
      const stalled = files.scan(dir, dir);
      const failure = expect(stalled).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(1_000);
      await failure;
    }
    const dir = directory('local');
    await expect(files.scan(dir, dir)).rejects.toThrow(
      'waiting for a stalled child',
    );
    expect(children).toHaveLength(16);

    children[0]?.emit('exit');
    const healthy = files.scan(dir, dir);
    expect(children).toHaveLength(17);
    children[16]?.emit('message', { ok: true, value: [] });
    await expect(healthy).resolves.toEqual(emptyScan);
  });

  it('accepts a scan past its first second while outcomes keep arriving', async () => {
    const dir = directory('large');
    const result = files.scan(dir, dir).catch(() => undefined);
    const child = children[0];
    await vi.advanceTimersByTimeAsync(600);
    child?.emit('message', { progress: true });
    await vi.advanceTimersByTimeAsync(600);
    const outcome = {
      ok: false,
      filePath: path.join(dir, 'bad.md'),
      error: 'invalid',
    };
    child?.emit('message', { progress: true, outcome });
    await vi.advanceTimersByTimeAsync(600);
    child?.emit('message', { ok: true, value: [] });
    await expect(result).resolves.toEqual({ ...emptyScan, errors: [outcome] });
    expect(child?.kill).not.toHaveBeenCalled();
  });

  it('keeps the lookup deadline independent of accelerated scheduling', async () => {
    const schedule = globalThis.setTimeout;
    const accelerated = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback, delay, ...args) =>
        schedule(callback, (delay ?? 0) / 20, ...args),
      );
    try {
      const result = files.scan(directory('healthy'));
      vi.advanceTimersByTime(100);
      children[0]?.emit('message', { ok: true, value: [] });
      await expect(result).resolves.toEqual(emptyScan);
    } finally {
      accelerated.mockRestore();
    }
  });

  it('discards partial results when scan progress stops', async () => {
    const dir = directory('partial');
    const result = files.scan(dir, dir);
    const assertion = expect(result).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(600);
    children[0]?.emit('message', { progress: true });
    await vi.advanceTimersByTimeAsync(999);
    expect(children[0]?.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(children[0]?.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it("starts the inactivity deadline at a slow helper's first message", async () => {
    announceStart = false;
    const result = files.scan(directory('slow-start'));
    const failure = expect(result).rejects.toThrow(
      'Filesystem scan lookup timed out',
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(children[0]?.kill).not.toHaveBeenCalled();
    children[0]?.emit('message', { started: true });
    await vi.advanceTimersByTimeAsync(999);
    expect(children[0]?.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(children[0]?.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('bounds a helper that never starts by the start-up limit', async () => {
    announceStart = false;
    const result = files.scan(directory('never-starts'));
    const failure = expect(result).rejects.toThrow(
      `its helper did not start within ${String(HELPER_STARTUP_MS)} ms`,
    );
    await vi.advanceTimersByTimeAsync(HELPER_STARTUP_MS - 1);
    expect(children[0]?.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(children[0]?.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('runs file-fingerprint observation in a helper and returns its result', async () => {
    const workspace = directory('observe-workspace');
    const source = isolatedFileFingerprint(boundary);
    const now = new Date('2026-12-21T00:00:00.000Z');
    const previousState = { fingerprints: {} };
    const result = source.observe(
      { globs: ['*.md'] },
      { now, previousState, workspacePath: workspace },
    );
    expect(children).toHaveLength(1);
    expect(children[0]?.send.mock.calls[0]?.[0]).toEqual({
      kind: 'observe',
      source: 'file-fingerprint',
      config: { globs: ['*.md'] },
      context: { previousState, now, workspacePath: workspace },
    });
    const value = { observations: [], nextState: { fingerprints: {} } };
    children[0]?.emit('message', { ok: true, value });
    await expect(result).resolves.toEqual(value);
    expect(source).toMatchObject({
      name: 'file-fingerprint',
      defaultPollMs: 30_000,
      stateful: true,
    });
  });

  it('fails an observation that stops reporting progress and keeps other directories running', async () => {
    const source = isolatedFileFingerprint(boundary);
    const stalled = source.observe(
      { globs: ['stall.fifo'] },
      { now: new Date(), workspacePath: directory('blocked') },
    );
    const failure = expect(stalled).rejects.toThrow(
      `file-fingerprint observation timed out after ${String(SOURCE_OBSERVE_INACTIVITY_MS)} ms`,
    );
    const healthy = source.observe(
      { globs: ['*.md'], cwd: 'docs' },
      { now: new Date(), workspacePath: directory('healthy') },
    );
    expect(children).toHaveLength(2);
    const value = { observations: [], nextState: { fingerprints: {} } };
    children[1]?.emit('message', { ok: true, value });
    await expect(healthy).resolves.toEqual(value);

    await vi.advanceTimersByTimeAsync(SOURCE_OBSERVE_INACTIVITY_MS - 1);
    expect(children[0]?.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(children[0]?.kill).toHaveBeenCalledWith('SIGKILL');
    // Until the killed helper exits, its glob root admits no new observation.
    await expect(
      source.observe(
        { globs: ['other.md'] },
        { now: new Date(), workspacePath: directory('blocked') },
      ),
    ).rejects.toThrow('waiting for a stalled child');
  });

  it('reports a source error from the helper as a failed observation', async () => {
    const result = boundary.observe(
      'file-fingerprint',
      { globs: ['a.txt'] },
      { now: new Date(), workspacePath: directory('racing') },
    );
    children[0]?.emit('message', {
      ok: false,
      error: 'File changed while reading: a.txt',
    });
    await expect(result).rejects.toThrow('File changed while reading: a.txt');
    expect(children[0]?.kill).not.toHaveBeenCalled();
  });

  it('keys admission by glob base so a stalled absolute path spares its workspace', async () => {
    const source = isolatedFileFingerprint(boundary);
    const workspace = directory('shared-workspace');
    const hung = directory('hung-mount');
    const stalled = source.observe(
      { globs: [`${hung}/**/*.log`] },
      { now: new Date(), workspacePath: workspace },
    );
    const failure = expect(stalled).rejects.toThrow('timed out');
    const sibling = () =>
      source.observe(
        { globs: ['docs/*.md'] },
        { now: new Date(), workspacePath: workspace },
      );
    const value = { observations: [], nextState: { fingerprints: {} } };
    const first = sibling();
    expect(children).toHaveLength(2);
    children[1]?.emit('message', { ok: true, value });
    await expect(first).resolves.toEqual(value);

    // Kill the stalled helper; it stays unreaped (uninterruptible wait).
    await vi.advanceTimersByTimeAsync(60_000);
    await failure;
    expect(children[0]?.kill).toHaveBeenCalledWith('SIGKILL');
    const second = sibling();
    children[1]?.emit('message', { ok: true, value });
    await expect(second).resolves.toEqual(value);
    // The hung base itself stays refused until its helper exits.
    await expect(
      source.observe(
        { globs: ['*.log'], cwd: hung },
        { now: new Date(), workspacePath: workspace },
      ),
    ).rejects.toThrow('waiting for a stalled child');
  });

  it('lets a slow observation run past the inactivity window while it reports progress', async () => {
    const result = boundary.observe(
      'file-fingerprint',
      { globs: ['**/*'] },
      { now: new Date(), workspacePath: directory('large-tree') },
    );
    for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
      await vi.advanceTimersByTimeAsync(5_000);
      children[0]?.emit('message', { progress: true });
    }
    expect(children[0]?.kill).not.toHaveBeenCalled();
    const value = { observations: [], nextState: { fingerprints: {} } };
    children[0]?.emit('message', { ok: true, value });
    await expect(result).resolves.toEqual(value);
  });

  it('forwards the helper error code across IPC', async () => {
    const result = boundary.observe(
      'file-fingerprint',
      { globs: ['secret.txt'] },
      { now: new Date(), workspacePath: directory('denied') },
    );
    children[0]?.emit('message', {
      ok: false,
      error: 'EACCES: permission denied',
      code: 'EACCES',
    });
    await expect(result).rejects.toMatchObject({
      message: 'EACCES: permission denied',
      code: 'EACCES',
    });
  });
});
