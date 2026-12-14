import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MonitorFileAccess } from '@agentmonitors/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonFilesystem } from './daemon-filesystem.js';
import { MonitorLookupScope } from './daemon-monitor-scope.js';

vi.mock('node:child_process', () => ({ fork: vi.fn() }));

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

  beforeEach(() => {
    vi.useFakeTimers();
    children = [];
    vi.mocked(fork)
      .mockReset()
      .mockImplementation(() => {
        const child = new Child();
        children.push(child);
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
    'groups two mount paths on the same device while leaving other directories independent',
    () => {
      const table = [
        '10 1 0:91 / /mnt/remote rw - nfs shared:/data rw',
        '11 1 0:91 / /mnt/alias rw - nfs shared:/data rw',
        '12 1 0:92 / /mnt/other rw - nfs other:/data rw',
        '13 1 0:93 / /tmp rw - tmpfs tmpfs rw',
      ].join('\n');
      const routes = new MonitorLookupScope(() => table);
      const scan = routes.forPath('scan', '/mnt/remote/workspace/monitors');
      const revalidate = routes.forPath('parse', '/mnt/alias/other/monitor.md');
      const other = routes.forPath('scan', '/mnt/other/monitors');
      const local = routes.forPath('scan', '/tmp/local');
      expect([...scan].filter((scope) => revalidate.has(scope))).toEqual([
        'mount:0:91',
      ]);
      expect(
        [...scan].some((scope) => other.has(scope) || local.has(scope)),
      ).toBe(false);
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
});
