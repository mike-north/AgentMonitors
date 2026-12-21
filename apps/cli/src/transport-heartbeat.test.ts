import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { ensurePrivateDir } from '@agentmonitors/core';
import { shouldReap } from './reap-decision.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_HEARTBEAT_TTL_MS,
  HOOK_HEARTBEAT_TTL_MS,
  TRANSPORT_HEARTBEAT_SCHEMA_VERSION,
  UNREADABLE_HEARTBEAT_REAP_AGE_MS,
  canReadHeartbeatRecord,
  channelReapProtectionUntil,
  heartbeatBindingMismatch,
  initializeTransportRegistry,
  isHeartbeatStale,
  isTransportHeartbeat,
  resolveChannelHeartbeatBindings,
  resolveChannelBindingAliases,
  readTransportHeartbeats,
  readTransportHeartbeatsResult,
  reapExpiredHeartbeats,
  removeTransportHeartbeat,
  transportRegistryDir,
  writeTransportHeartbeat,
  type TransportHeartbeat,
} from './transport-heartbeat.js';

/**
 * Transport heartbeat persistence (issue #425).
 *
 * These run against a REAL filesystem under an isolated `XDG_DATA_HOME` rather
 * than an in-memory `fs`: the whole point of the record is that a separate process
 * (`doctor`) can read what another process (`channel serve` / `hook deliver`)
 * wrote, so a mock that never exercises the shared path, the atomic rename, or
 * the JSON round-trip would prove nothing about the property under test.
 */

/** Race and fault hooks around real filesystem operations and stat observations. */
const interleaving = vi.hoisted(
  (): {
    candidate?: string;
    afterIdentity?: () => void;
    afterLstat?: () => void;
    beforeRemove?: () => void;
    zeroInode?: boolean;
    /** Supply comparable inode values even when the filesystem reports zero. */
    fixedInode?: boolean;
    /** Model different generation timestamps for an actual replacement. */
    replacementTimestamp?: boolean;
    /** Isolate each generation field without relying on filesystem timestamp resolution. */
    changedPathField?:
      | 'dev'
      | 'ino'
      | 'size'
      | 'mtimeNs'
      | 'ctimeNs'
      | 'birthtimeNs';
    /** One-shot syscall failures must preserve the candidate for a later pass. */
    failure?: 'open' | 'fstat' | 'read' | 'lstat';
    failed?: string;
    /** Every successfully opened candidate must be closed, including on errors. */
    descriptors: Set<number>;
  } => ({ descriptors: new Set() }),
);

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof fsPromises>()),
}));

function markChannelWriterGone(): void {
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('writer exited'), { code: 'ESRCH' });
  });
}

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  /** Override one observation while keeping the native Stats methods. */
  const withStatField = <T extends object, K extends keyof T>(
    stat: T,
    field: K,
    value: T[K],
  ): T =>
    new Proxy(stat, {
      get: (target, key) =>
        key === field ? value : (Reflect.get(target, key) as unknown),
    });
  const fail = (stage: 'open' | 'fstat' | 'read' | 'lstat'): void => {
    if (interleaving.failure === stage) {
      delete interleaving.failure;
      interleaving.failed = stage;
      throw Object.assign(new Error(`injected ${stage} failure`), {
        code: 'EIO',
      });
    }
  };
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const tracked = args[0] === interleaving.candidate;
      if (tracked) fail('open');
      const fd = fs.openSync(...args);
      if (tracked) interleaving.descriptors.add(fd);
      return fd;
    },
    closeSync: (fd: number) => {
      fs.closeSync(fd);
      interleaving.descriptors.delete(fd);
    },
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (
        typeof args[0] === 'number' &&
        interleaving.descriptors.has(args[0])
      ) {
        fail('read');
      }
      return fs.readFileSync(...args);
    },
    fstatSync: (...args: Parameters<typeof fs.fstatSync>) => {
      const tracked = interleaving.descriptors.has(args[0]);
      if (tracked) fail('fstat');
      const result = fs.fstatSync(...args);
      if (!tracked) return result;
      const callback = interleaving.afterIdentity;
      delete interleaving.afterIdentity;
      callback?.();
      if (!('ctimeNs' in result)) return result;
      let observed = interleaving.zeroInode
        ? withStatField(result, 'ino', 0n)
        : interleaving.fixedInode
          ? withStatField(result, 'ino', 42n)
          : result;
      if (interleaving.replacementTimestamp)
        observed = withStatField(observed, 'ctimeNs', 100n);
      return observed;
    },
    lstatSync: (...args: Parameters<typeof fs.lstatSync>) => {
      const tracked = args[0] === interleaving.candidate;
      if (tracked) fail('lstat');
      const result = fs.lstatSync(...args);
      if (!tracked || result === undefined || !('ctimeNs' in result)) {
        return result;
      }
      let identity = interleaving.zeroInode
        ? withStatField(result, 'ino', 0n)
        : interleaving.fixedInode
          ? withStatField(result, 'ino', 42n)
          : result;
      if (interleaving.replacementTimestamp)
        identity = withStatField(identity, 'ctimeNs', 101n);
      const field = interleaving.changedPathField;
      const observed =
        field === undefined
          ? identity
          : withStatField(identity, field, identity[field] + 1n);
      const callback = interleaving.afterLstat;
      delete interleaving.afterLstat;
      callback?.();
      return observed;
    },
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      if (args[0] === interleaving.candidate) {
        const callback = interleaving.beforeRemove;
        delete interleaving.beforeRemove;
        callback?.();
      }
      return fs.rmSync(...args);
    },
  };
});

let dataHome: string;
let previousDataHome: string | undefined;

beforeEach(() => {
  previousDataHome = process.env['XDG_DATA_HOME'];
  dataHome = mkdtempSync(path.join(os.tmpdir(), 'am-transport-hb-'));
  process.env['XDG_DATA_HOME'] = dataHome;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(interleaving.descriptors.size).toBe(0);
  delete interleaving.candidate;
  delete interleaving.failure;
  delete interleaving.failed;
  delete interleaving.afterIdentity;
  delete interleaving.afterLstat;
  delete interleaving.beforeRemove;
  delete interleaving.zeroInode;
  delete interleaving.fixedInode;
  delete interleaving.replacementTimestamp;
  delete interleaving.changedPathField;
  if (previousDataHome === undefined) {
    delete process.env['XDG_DATA_HOME'];
  } else {
    process.env['XDG_DATA_HOME'] = previousDataHome;
  }
  rmSync(dataHome, { recursive: true, force: true });
});

const WORKSPACE = '/repos/agentmonitors';
const SOCKET = '/tmp/agentmonitors-test.sock';

describe('candidate failure isolation', () => {
  it.each(['open', 'fstat', 'read', 'lstat'] as const)(
    'retains both candidate kinds after %s failure without leaking a descriptor or making artifacts',
    (stage) => {
      markChannelWriterGone();
      const now = new Date('2026-11-25T12:00:00Z');
      const old = new Date(
        now.getTime() - UNREADABLE_HEARTBEAT_REAP_AGE_MS - 1000,
      );
      const input = {
        transport: 'channel' as const,
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
      };
      for (const kind of ['unreadable', 'stale-valid']) {
        const record = writeTransportHeartbeat({ ...input, now: old });
        expect(record).toBeDefined();
        const [name] = readdirSync(transportRegistryDir());
        if (!name) throw new Error('missing heartbeat');
        const file = path.join(transportRegistryDir(), name);
        if (kind === 'unreadable') {
          writeFileSync(file, '{"schemaVersion":0}');
          utimesSync(file, old, old);
        }
        const content = readFileSync(file, 'utf8');
        expect(readTransportHeartbeatsResult().readFailed).toBe(false);
        interleaving.candidate = file;
        delete interleaving.failed;
        interleaving.failure = stage;

        expect(() => reapExpiredHeartbeats(now)).not.toThrow();

        expect(interleaving.failed).toBe(stage);
        expect(interleaving.descriptors.size).toBe(0);
        expect(readdirSync(transportRegistryDir())).toEqual([name]);
        expect(readFileSync(file, 'utf8')).toBe(content);
        reapExpiredHeartbeats(now);
        expect(readdirSync(transportRegistryDir())).toEqual([]);
      }
    },
  );

  it('leaves special files unchanged while cleaning regular candidates', () => {
    const now = new Date('2026-11-25T12:00:00Z');
    ensurePrivateDir(transportRegistryDir());
    const target = path.join(dataHome, 'outside-registry');
    writeFileSync(target, '{"schemaVersion":0}');
    utimesSync(target, new Date(0), new Date(0));
    const link = path.join(transportRegistryDir(), 'link.json');
    if (process.platform !== 'win32') symlinkSync(target, link);
    mkdirSync(path.join(transportRegistryDir(), 'directory.json'));
    const ordinary = path.join(transportRegistryDir(), 'ordinary.json');
    writeFileSync(ordinary, '{"schemaVersion":0}');
    utimesSync(ordinary, new Date(0), new Date(0));
    expect(readTransportHeartbeatsResult().readFailed).toBe(false);

    expect(() => reapExpiredHeartbeats(now)).not.toThrow();

    expect(readFileSync(target, 'utf8')).toBe('{"schemaVersion":0}');
    if (process.platform !== 'win32') expect(existsSync(link)).toBe(true);
    expect(readdirSync(transportRegistryDir()).sort()).toEqual(
      process.platform === 'win32'
        ? ['directory.json']
        : ['directory.json', 'link.json'],
    );
    expect(interleaving.descriptors.size).toBe(0);
  });

  it.each([
    [1, 1],
    [12345, 12345],
    [1e20, 3 * CHANNEL_HEARTBEAT_TTL_MS],
  ])(
    'uses channel ttlMs=%s capped to %s with a strict cleanup boundary',
    (ttlMs, effectiveTtlMs) => {
      markChannelWriterGone();
      const now = new Date('2026-11-25T12:00:00Z');
      expect(
        writeTransportHeartbeat({
          transport: 'channel',
          workspacePath: WORKSPACE,
          socketPath: SOCKET,
          ttlMs,
          now,
        }),
      ).toBeDefined();
      const [name] = readdirSync(transportRegistryDir());
      if (!name) throw new Error('missing heartbeat');

      expect(readTransportHeartbeatsResult().readFailed).toBe(false);
      const grace =
        CHANNEL_HEARTBEAT_TTL_MS + Math.floor(CHANNEL_HEARTBEAT_TTL_MS / 3);
      reapExpiredHeartbeats(new Date(now.getTime() + effectiveTtlMs + grace));
      expect(readdirSync(transportRegistryDir())).toEqual([name]);
      reapExpiredHeartbeats(
        new Date(now.getTime() + effectiveTtlMs + grace + 1),
      );
      expect(readdirSync(transportRegistryDir())).toEqual([]);
    },
  );
});

describe('identity-checked heartbeat cleanup', () => {
  it.each([
    { field: 'dev', zeroInode: false },
    { field: 'dev', zeroInode: true },
    { field: 'ino', zeroInode: false },
    { field: 'size', zeroInode: true },
    { field: 'mtimeNs', zeroInode: true },
    { field: 'ctimeNs', zeroInode: true },
    { field: 'birthtimeNs', zeroInode: true },
  ] as const)(
    'detects a changed $field independently (zero inode: $zeroInode)',
    ({ field, zeroInode }) => {
      const now = new Date('2026-11-25T12:00:00Z');
      ensurePrivateDir(transportRegistryDir());
      const file = path.join(transportRegistryDir(), 'expired.json');
      writeFileSync(file, '{"schemaVersion":0}');
      utimesSync(file, new Date(0), new Date(0));
      expect(readTransportHeartbeatsResult().readFailed).toBe(false);
      // Observe the same file on both sides of the comparison, varying only
      // the named field instead of letting a real replacement change several.
      interleaving.candidate = file;
      interleaving.zeroInode = zeroInode;
      interleaving.fixedInode = !zeroInode;
      interleaving.changedPathField = field;
      const compared = vi.fn(() => interleaving.descriptors.size);
      interleaving.afterLstat = compared;

      reapExpiredHeartbeats(now);

      expect(compared).toHaveReturnedWith(1);
      expect(readdirSync(transportRegistryDir())).toEqual(['expired.json']);
      delete interleaving.changedPathField;
      reapExpiredHeartbeats(now);
      expect(readdirSync(transportRegistryDir())).toEqual([]);
    },
  );

  it('retains an equal-size equal-mtime replacement published before lstat when inode numbers are unavailable', () => {
    markChannelWriterGone();
    const now = new Date('2026-11-25T12:00:00Z');
    const old = new Date(now.getTime() - 3 * CHANNEL_HEARTBEAT_TTL_MS);
    const input = {
      transport: 'channel' as const,
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
    };
    expect(writeTransportHeartbeat({ ...input, now: old })).toBeDefined();
    const [name] = readdirSync(transportRegistryDir());
    if (!name) throw new Error('missing heartbeat');
    const file = path.join(transportRegistryDir(), name);
    utimesSync(file, new Date(0), new Date(0));
    const identity = statSync(file);
    expect(readTransportHeartbeatsResult().readFailed).toBe(false);
    interleaving.candidate = file;
    interleaving.zeroInode = true;
    interleaving.replacementTimestamp = true;
    const refresh = vi.fn(() => {
      const fresh = writeTransportHeartbeat({ ...input, now });
      // Equal observable metadata must not turn a different generation into
      // the stale candidate that was read through the original descriptor.
      utimesSync(file, new Date(0), new Date(0));
      return fresh;
    });
    interleaving.afterIdentity = refresh;

    reapExpiredHeartbeats(now);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.results[0]?.type).toBe('return');
    expect(canReadHeartbeatRecord(refresh.mock.results[0]?.value)).toBe(true);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).size).toBe(identity.size);
    expect(statSync(file).mtimeMs).toBe(identity.mtimeMs);
    expect(readTransportHeartbeats()[0]?.updatedAt).toBe(now.toISOString());
  });

  it.each(['unreadable', 'stale-valid'] as const)(
    'retains a fresh replacement of a %s candidate',
    (kind) => {
      markChannelWriterGone();
      const now = new Date();
      const old = new Date(
        now.getTime() - UNREADABLE_HEARTBEAT_REAP_AGE_MS - 1000,
      );
      const input = {
        transport: 'channel' as const,
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
      };
      writeTransportHeartbeat({ ...input, now: old });
      const [name] = readdirSync(transportRegistryDir());
      if (name === undefined) throw new Error('missing heartbeat');
      const file = path.join(transportRegistryDir(), name);
      if (kind === 'unreadable') {
        writeFileSync(file, '{"schemaVersion":0}');
        utimesSync(file, old, old);
      }

      expect(readTransportHeartbeatsResult().readFailed).toBe(false);
      const refresh = vi.fn(() => writeTransportHeartbeat({ ...input, now }));
      // Publishing after fstat must not change the descriptor's identity or
      // payload, but the final path check must notice the different file.
      interleaving.candidate = file;
      interleaving.afterIdentity = refresh;

      reapExpiredHeartbeats(now);

      expect(refresh).toHaveBeenCalledTimes(1);
      expect(canReadHeartbeatRecord(refresh.mock.results[0]?.value)).toBe(true);
      expect(existsSync(file)).toBe(true);
      expect(readTransportHeartbeats()[0]?.updatedAt).toBe(now.toISOString());
      expect(readdirSync(transportRegistryDir())).toEqual([name]);
    },
  );

  it.each([
    { kind: 'unreadable', zeroInode: false },
    { kind: 'stale-valid', zeroInode: false },
    { kind: 'unreadable', zeroInode: true },
    { kind: 'stale-valid', zeroInode: true },
  ])(
    'leaves only the original $kind file after an unlink failure and reaps it on a later pass (zero inode: $zeroInode)',
    ({ kind, zeroInode }) => {
      markChannelWriterGone();
      const now = new Date();
      const old = new Date(
        now.getTime() - UNREADABLE_HEARTBEAT_REAP_AGE_MS - 1000,
      );
      writeTransportHeartbeat({
        transport: 'channel',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        now: old,
      });
      const [name] = readdirSync(transportRegistryDir());
      if (name === undefined) throw new Error('missing heartbeat');
      const file = path.join(transportRegistryDir(), name);
      if (kind === 'unreadable') {
        writeFileSync(file, '{"schemaVersion":0}');
        utimesSync(file, old, old);
      }
      expect(readTransportHeartbeatsResult().readFailed).toBe(false);
      interleaving.candidate = file;
      interleaving.zeroInode = zeroInode;
      const failUnlink = vi.fn(() => {
        throw new Error('injected unlink failure');
      });
      interleaving.beforeRemove = failUnlink;

      expect(() => reapExpiredHeartbeats(now)).not.toThrow();

      expect(failUnlink).toHaveBeenCalledTimes(1);
      expect(readdirSync(transportRegistryDir())).toEqual([name]);
      reapExpiredHeartbeats(now);
      expect(readdirSync(transportRegistryDir())).toEqual([]);
    },
  );

  it('recreates a heartbeat on its next write after replacement in the final unlink window', () => {
    const now = new Date();
    const old = new Date(
      now.getTime() - UNREADABLE_HEARTBEAT_REAP_AGE_MS - 1000,
    );
    const input = {
      transport: 'channel' as const,
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
    };
    writeTransportHeartbeat({ ...input, now: old });
    const [name] = readdirSync(transportRegistryDir());
    if (name === undefined) throw new Error('missing heartbeat');
    const file = path.join(transportRegistryDir(), name);
    writeFileSync(file, '{"schemaVersion":0}');
    utimesSync(file, old, old);
    expect(readTransportHeartbeatsResult().readFailed).toBe(false);
    const refresh = vi.fn(() => writeTransportHeartbeat({ ...input, now }));
    // lstat and unlink are distinct operations. This intentionally exercises
    // the remaining window rather than claiming the check makes them atomic.
    interleaving.candidate = file;
    interleaving.afterLstat = refresh;
    const pinnedAtRemoval = vi.fn(() => interleaving.descriptors.size);
    interleaving.beforeRemove = pinnedAtRemoval;

    reapExpiredHeartbeats(now);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(pinnedAtRemoval).toHaveReturnedWith(1);
    expect(canReadHeartbeatRecord(refresh.mock.results[0]?.value)).toBe(true);
    expect(readdirSync(transportRegistryDir())).toEqual([]);
    const nextWrite = new Date(now.getTime() + CHANNEL_HEARTBEAT_TTL_MS / 3);
    expect(writeTransportHeartbeat({ ...input, now: nextWrite })).toBeDefined();
    expect(readTransportHeartbeats()[0]?.updatedAt).toBe(
      nextWrite.toISOString(),
    );
    expect(readdirSync(transportRegistryDir())).toEqual([name]);
  });
});

describe('unreadable heartbeat retention', () => {
  it('allows at least two hook leases before discarding unreadable evidence', () => {
    expect(UNREADABLE_HEARTBEAT_REAP_AGE_MS).toBeGreaterThanOrEqual(
      2 * HOOK_HEARTBEAT_TTL_MS,
    );
  });

  it.each([0, 99, 'bad-shape', 'non-json'])(
    'reaps %s only beyond the mtime boundary',
    (kind) => {
      const now = new Date('2026-11-25T12:00:00Z');
      const valid = writeTransportHeartbeat({
        transport: 'hook',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        now,
      });
      expect(canReadHeartbeatRecord(valid)).toBe(true);
      const content =
        typeof kind === 'number'
          ? JSON.stringify({
              ...valid,
              schemaVersion: kind,
              updatedAt: '2099-01-01T00:00:00Z',
              ttlMs: 1,
            })
          : kind === 'bad-shape'
            ? '{}'
            : 'not json';
      expect(
        canReadHeartbeatRecord(
          typeof kind === 'number' ? { ...valid, schemaVersion: kind } : {},
        ),
      ).toBe(false);
      for (const delta of [-1000, 0, 1000]) {
        const file = path.join(
          transportRegistryDir(),
          `channel-unreadable-${delta}.json`,
        );
        writeFileSync(file, content);
        const mtime = new Date(
          now.getTime() - UNREADABLE_HEARTBEAT_REAP_AGE_MS - delta,
        );
        utimesSync(file, mtime, mtime);
      }
      const temp = path.join(
        transportRegistryDir(),
        'channel-unreadable.json.123.tmp',
      );
      writeFileSync(temp, content);
      utimesSync(temp, new Date(0), new Date(0));
      expect(readTransportHeartbeatsResult().readFailed).toBe(false);
      reapExpiredHeartbeats(now);
      for (const delta of [-1000, 0, 1000]) {
        expect(
          existsSync(
            path.join(
              transportRegistryDir(),
              `channel-unreadable-${delta}.json`,
            ),
          ),
        ).toBe(delta <= 0);
      }
      expect(existsSync(temp)).toBe(true);
      const scan = readTransportHeartbeatsResult();
      expect(scan.readFailed).toBe(false);
      expect(scan.records).toHaveLength(1);
    },
  );

  it.each([
    { schemaVersion: 99, expected: true },
    { schemaVersion: 0, expected: false },
    { schemaVersion: TRANSPORT_HEARTBEAT_SCHEMA_VERSION, expected: false },
    {
      schemaVersion: TRANSPORT_HEARTBEAT_SCHEMA_VERSION + 0.5,
      expected: false,
    },
    { schemaVersion: '99', expected: false },
    { schemaVersion: null, expected: false },
  ])(
    'reports only integer newer schema metadata: %s',
    ({ schemaVersion, expected }) => {
      ensurePrivateDir(transportRegistryDir());
      writeFileSync(
        path.join(transportRegistryDir(), 'channel-format.json'),
        JSON.stringify({ schemaVersion }),
      );
      const scan = readTransportHeartbeatsResult();
      expect(scan.readFailed).toBe(false);
      expect(scan.newerSchemaPresent).toBe(expected);
    },
  );
});

describe('writeTransportHeartbeat', () => {
  it.skipIf(process.platform === 'win32')(
    'does not tighten a symlink target at daemon initialization',
    () => {
      const target = path.join(dataHome, 'target');
      mkdirSync(target, { mode: 0o755 });
      chmodSync(target, 0o755);
      mkdirSync(path.dirname(transportRegistryDir()), {
        recursive: true,
        mode: 0o700,
      });
      symlinkSync(target, transportRegistryDir());
      expect(initializeTransportRegistry()).toBe(false);
      expect(statSync(target).mode & 0o777).toBe(0o755);
    },
  );
  it.skipIf(process.platform === 'win32')(
    'initializes a legacy registry so the idle reader sees a readable empty directory',
    () => {
      mkdirSync(transportRegistryDir(), { recursive: true, mode: 0o755 });
      chmodSync(transportRegistryDir(), 0o755);
      expect(readTransportHeartbeatsResult().readFailed).toBe(true);
      expect(initializeTransportRegistry()).toBe(true);
      expect(statSync(transportRegistryDir()).mode & 0o777).toBe(0o700);
      expect(readTransportHeartbeatsResult()).toEqual({
        records: [],
        newerSchemaPresent: false,
        readFailed: false,
      });
    },
  );
  it('tightens an existing registry and reads the real writer record from it', () => {
    mkdirSync(transportRegistryDir(), { recursive: true, mode: 0o755 });
    chmodSync(transportRegistryDir(), 0o755);
    const base = {
      transport: 'hook' as const,
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'real-writer',
    };
    expect(readTransportHeartbeatsResult().readFailed).toBe(
      process.platform !== 'win32',
    );
    expect(writeTransportHeartbeat(base)).toBeDefined();
    expect(readTransportHeartbeats()).toEqual([
      expect.objectContaining({
        transport: 'hook',
        hostSessionId: 'real-writer',
      }),
    ]);
    if (process.platform !== 'win32') {
      expect(statSync(transportRegistryDir()).mode & 0o777).toBe(0o700);
    }
  });
  it.skipIf(process.platform === 'win32').each(['fifo', 'symlink'])(
    'does not block on a final-path %s or another FIFO during cleanup',
    (kind) => {
      const base = {
        transport: 'codex' as const,
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        hostSessionId: 'thread',
      };
      writeTransportHeartbeat(base);
      const name = readdirSync(transportRegistryDir()).find((entry) =>
        entry.startsWith('codex-'),
      );
      if (!name) throw new Error('missing record');
      const target = path.join(transportRegistryDir(), name);
      const fifo = path.join(dataHome, 'fifo');
      const other = path.join(transportRegistryDir(), 'other.json');
      execFileSync('mkfifo', [fifo, other]);
      rmSync(target);
      if (kind === 'fifo') renameSync(fifo, target);
      else symlinkSync(fifo, target);
      const children = [kind === 'fifo' ? target : fifo, other].map((file) =>
        spawn(
          process.execPath,
          [
            '-e',
            'setTimeout(() => setInterval(() => { try { const fs = require("node:fs"); const fd = fs.openSync(process.argv[1], fs.constants.O_WRONLY | fs.constants.O_NONBLOCK); fs.closeSync(fd); } catch {} }, 50), 700)',
            file,
          ],
          { stdio: 'ignore' },
        ),
      );
      try {
        const start = performance.now();
        writeTransportHeartbeat(base);
        expect(performance.now() - start).toBeLessThan(500);
        expect(readTransportHeartbeats()).toEqual([
          expect.objectContaining({ transport: 'codex' }),
        ]);
      } finally {
        for (const child of children) child.kill();
      }
    },
    5000,
  );
  it.skipIf(process.platform === 'win32')(
    'preserves Codex push delivery across refreshes and rejects a planted temporary symlink',
    () => {
      const base = {
        transport: 'codex' as const,
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        hostSessionId: 'thread',
        sessionId: 'lead',
      };
      writeTransportHeartbeat({
        ...base,
        now: new Date('2026-07-19T11:00:00Z'),
        lastDeliveryAt: new Date('2026-07-19T10:00:00Z'),
      });
      const name = readdirSync(transportRegistryDir()).find((entry) =>
        entry.startsWith('codex-'),
      );
      expect(name).toBeDefined();
      if (name === undefined) throw new Error('missing Codex heartbeat');
      const target = path.join(transportRegistryDir(), name);
      const victim = path.join(dataHome, 'victim');
      writeFileSync(victim, 'untouched');
      symlinkSync(victim, `${target}.${String(process.pid)}.tmp`);
      writeTransportHeartbeat({
        ...base,
        now: new Date('2026-07-19T11:01:00Z'),
      });
      expect(readFileSync(victim, 'utf8')).toBe('untouched');
      expect(readTransportHeartbeats()).toEqual([
        expect.objectContaining({
          transport: 'codex',
          updatedAt: '2026-07-19T11:01:00.000Z',
          lastDeliveryAt: '2026-07-19T10:00:00.000Z',
        }),
      ]);
    },
  );
  it('keeps Codex and Claude hook records independent for equal host ids', () => {
    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'same',
      sessionId: 'claude',
    });
    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'same',
      sessionId: 'codex',
      adapter: 'codex',
    });
    expect(
      readTransportHeartbeats()
        .map((record) => record.sessionId)
        .sort(),
    ).toEqual(['claude', 'codex']);
  });
  it('records every field the health surface compares against', () => {
    const now = new Date('2026-07-19T12:00:00.000Z');
    const written = writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'host-1',
      sessionId: 'session-1',
      now,
    });

    expect(written).toBeDefined();
    const [record] = readTransportHeartbeats();
    expect(record).toBeDefined();
    expect(record).toMatchObject({
      schemaVersion: TRANSPORT_HEARTBEAT_SCHEMA_VERSION,
      transport: 'channel',
      pid: process.pid,
      execPath: process.execPath,
      home: os.homedir(),
      dataRoot: dataHome,
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'host-1',
      sessionId: 'session-1',
      updatedAt: '2026-07-19T12:00:00.000Z',
      ttlMs: CHANNEL_HEARTBEAT_TTL_MS,
    });
  });

  it('reports the real CLI version, never a hardcoded literal', () => {
    // A frozen version string makes every release indistinguishable, which
    // defeats the "which build is serving this session?" question the record
    // exists to answer.
    const manifest = JSON.parse(
      readFileSync(
        path.join(import.meta.dirname, '..', 'package.json'),
        'utf-8',
      ),
    ) as { version: string };

    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
    });

    expect(readTransportHeartbeats()[0]?.version).toBe(manifest.version);
  });

  it('gives the hook transport a lease long enough to survive an idle human', () => {
    // There is no hook process between prompts by design; a channel-length TTL
    // would report a healthy hook setup as dead during any pause.
    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
    });
    expect(readTransportHeartbeats()[0]?.ttlMs).toBe(HOOK_HEARTBEAT_TTL_MS);
    expect(HOOK_HEARTBEAT_TTL_MS).toBeGreaterThan(CHANNEL_HEARTBEAT_TTL_MS);
  });

  it('keys channel records per host session so two sessions both stay visible', () => {
    // Detecting "MY session's channel is bound elsewhere" requires per-session
    // records; a shared key would let one session's server overwrite another's.
    for (const hostSessionId of ['host-a', 'host-b']) {
      writeTransportHeartbeat({
        transport: 'channel',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        hostSessionId,
      });
    }

    const ids = readTransportHeartbeats().map((record) => record.hostSessionId);
    expect(ids.sort()).toEqual(['host-a', 'host-b']);
  });

  it('keys hook records per host session, so each active lead has its own evidence', () => {
    // Workspace keying capped this at ONE record, so only the most recent
    // prompter could ever be "covered" — which made a healthy multi-session
    // workspace indistinguishable from a genuine gap and produced a false RED
    // (issue #425 review, round 6 follow-up).
    for (const hostSessionId of ['lead-a', 'lead-b']) {
      writeTransportHeartbeat({
        transport: 'hook',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        hostSessionId,
      });
    }

    const ids = readTransportHeartbeats()
      .map((record) => record.hostSessionId)
      .sort();
    expect(ids).toEqual(['lead-a', 'lead-b']);
  });

  it("overwrites one session's hook record in place, so prompts do not accumulate files", () => {
    // Bounded by SESSIONS, not prompts: `hook deliver` is a fresh process every
    // prompt, and the same session must reuse its own record rather than
    // leaving one file per prompt the user ever submitted.
    for (let i = 0; i < 3; i++) {
      writeTransportHeartbeat({
        transport: 'hook',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        hostSessionId: 'lead-a',
      });
    }
    expect(readTransportHeartbeats()).toHaveLength(1);
  });

  it('writes records outside the per-workspace directory, so a misbound transport is findable', () => {
    // This is the load-bearing layout decision: a channel that resolved
    // workspace X must be visible to a `doctor` run in workspace Y, or the
    // single most important failure mode is undetectable by construction.
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: '/some/other/workspace',
      socketPath: SOCKET,
      hostSessionId: 'host-1',
    });

    expect(transportRegistryDir()).toBe(
      path.join(dataHome, 'agentmonitors', 'transports'),
    );
    const [record] = readTransportHeartbeats();
    expect(record?.workspacePath).toBe('/some/other/workspace');
  });

  it('confines a host session id with path separators to a single segment', () => {
    // The host session id is untrusted input; a `../` in it must not let a
    // heartbeat escape the registry and overwrite an unrelated file.
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: '../../escape',
    });

    const records = readTransportHeartbeats();
    expect(records).toHaveLength(1);
    expect(records[0]?.hostSessionId).toBe('../../escape');
  });

  it('never throws when the registry cannot be written', () => {
    // Both writers sit on delivery-critical paths; an observability record must
    // not be able to break the delivery it observes.
    //
    // The unwritable location is a path whose PARENT IS A REGULAR FILE, so
    // every `mkdir` beneath it fails `ENOTDIR` immediately. Two alternatives
    // were tried and are wrong:
    //
    // - `/proc/<missing>/…` (what this test used originally) HANGS FOREVER on
    //   Linux: `mkdirSync(path, { recursive: true })` under procfs never
    //   returns, while a plain non-recursive `mkdirSync` on the same path
    //   throws `ENOENT` in under a millisecond. Because that call is
    //   SYNCHRONOUS, vitest cannot interrupt it — its test timeout never
    //   fires, the worker spins, and the whole run hangs with no output.
    //   That is exactly how this suite burned CI's entire 30-minute budget
    //   four times with a completely silent log. It passed locally only
    //   because macOS has no `/proc`, so the same call failed instantly.
    // - A `chmod 0500` directory does not work either: CI containers run as
    //   root, and root ignores permission bits, so the write would SUCCEED and
    //   the test would silently stop testing anything.
    const blocker = path.join(dataHome, 'not-a-directory');
    writeFileSync(blocker, 'regular file, not a directory');
    process.env['XDG_DATA_HOME'] = path.join(blocker, 'nested');

    const startedAt = Date.now();
    expect(() =>
      writeTransportHeartbeat({
        transport: 'hook',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
      }),
    ).not.toThrow();
    // Guards the regression above: the failure path must fail FAST. A blocking
    // filesystem call here cannot be caught by a test timeout (it is
    // synchronous), so the only way to catch it is to assert afterwards that
    // we got here at all and promptly. The bound is deliberately loose — this
    // work is sub-millisecond in practice — so it flags a hang, never slowness.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });
});

describe('removeTransportHeartbeat', () => {
  it('removes the record so a clean shutdown reads as absent, not stale', () => {
    // "No channel" and "stale channel" point at different fixes.
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'host-1',
    });
    expect(readTransportHeartbeats()).toHaveLength(1);

    removeTransportHeartbeat('channel', {
      workspacePath: WORKSPACE,
      hostSessionId: 'host-1',
    });
    expect(readTransportHeartbeats()).toHaveLength(0);
  });

  it('never throws when the record is already gone', () => {
    expect(() =>
      removeTransportHeartbeat('channel', {
        workspacePath: WORKSPACE,
        hostSessionId: 'never-written',
      }),
    ).not.toThrow();
  });
});

describe('readTransportHeartbeats', () => {
  it('returns an empty list before any transport has run', () => {
    expect(readTransportHeartbeats()).toEqual([]);
  });

  it('skips a corrupt record instead of blinding the surface to the rest', () => {
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'host-good',
    });
    writeFileSync(
      path.join(transportRegistryDir(), 'channel-corrupt.json'),
      '{ this is not json',
    );

    const records = readTransportHeartbeats();
    expect(records).toHaveLength(1);
    expect(records[0]?.hostSessionId).toBe('host-good');
  });

  it('skips a record written by an incompatible future schema', () => {
    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'valid',
    });
    writeFileSync(
      path.join(transportRegistryDir(), 'channel-future.json'),
      JSON.stringify({
        schemaVersion: TRANSPORT_HEARTBEAT_SCHEMA_VERSION + 1,
        transport: 'channel',
        pid: 1,
        cliPath: '',
        execPath: '',
        version: '9.9.9',
        home: '/h',
        dataRoot: '/d',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        startedAt: '2026-07-19T00:00:00.000Z',
        updatedAt: '2026-07-19T00:00:00.000Z',
        ttlMs: 1,
      }),
    );
    const scan = readTransportHeartbeatsResult();
    expect(scan.readFailed).toBe(false);
    expect(scan.newerSchemaPresent).toBe(true);
    expect(scan.records).toEqual([
      expect.objectContaining({
        hostSessionId: 'valid',
        schemaVersion: TRANSPORT_HEARTBEAT_SCHEMA_VERSION,
      }),
    ]);
  });
});

describe('isTransportHeartbeat', () => {
  const valid = {
    schemaVersion: 1,
    transport: 'hook',
    pid: 1,
    cliPath: '/bin/agentmonitors',
    execPath: '/bin/node',
    version: '1.0.0',
    home: '/home/me',
    dataRoot: '/home/me/.local/share',
    workspacePath: WORKSPACE,
    socketPath: SOCKET,
    startedAt: '2026-07-19T00:00:00.000Z',
    updatedAt: '2026-07-19T00:00:00.000Z',
    ttlMs: 1000,
  };

  it('accepts records with and without the startup entry identity', () => {
    expect(isTransportHeartbeat(valid)).toBe(true);
    expect(
      isTransportHeartbeat({ ...valid, cliRealPath: '/opt/cli.cjs' }),
    ).toBe(true);
    expect(isTransportHeartbeat({ ...valid, cliRealPath: 42 })).toBe(false);
  });

  it.each([
    ['null', null],
    ['an array', [valid]],
    ['a string', 'heartbeat'],
    ['a number', 42],
  ])('rejects %s', (_label, value) => {
    expect(isTransportHeartbeat(value)).toBe(false);
  });

  it('rejects a record missing a field the health surface compares', () => {
    // A silently-absent `workspacePath` would read as "no mismatch" — a false
    // clean bill of health, the exact failure this surface exists to prevent.
    const { workspacePath: _omitted, ...withoutWorkspace } = valid;
    expect(isTransportHeartbeat(withoutWorkspace)).toBe(false);
  });

  it('rejects an unknown transport name', () => {
    expect(
      isTransportHeartbeat({ ...valid, transport: 'carrier-pigeon' }),
    ).toBe(false);
  });

  it.each([
    ['an infinite ttl (JSON 1e309 overflows to Infinity)', Infinity],
    ['a negative-infinite ttl', -Infinity],
    ['a NaN ttl', NaN],
    ['a zero ttl (not a lease)', 0],
    ['a negative ttl (stale the instant it is written)', -1000],
  ])('rejects %s', (_label, ttlMs) => {
    // An infinite lease makes `isHeartbeatStale`'s `age > ttlMs` false forever:
    // the record is immortal, never reported stale, and never reaped, so a dead
    // transport reads as `running` permanently (issue #425 review).
    expect(isTransportHeartbeat({ ...valid, ttlMs })).toBe(false);
  });

  it.each([
    ['a non-integer pid', 1.5],
    ['an infinite pid', Infinity],
    ['a NaN schemaVersion', NaN],
  ])('rejects %s', (_label, _value) => {
    const key = _label.includes('schemaVersion') ? 'schemaVersion' : 'pid';
    expect(isTransportHeartbeat({ ...valid, [key]: _value })).toBe(false);
  });

  it('survives a PERSISTED non-finite lease without treating it as live', () => {
    // End to end through the real registry: `1e309` is valid JSON that parses
    // to `Infinity`, so this is reachable from a hand-edited or
    // future-version record, not just a synthetic object.
    mkdirSync(transportRegistryDir(), { recursive: true });
    // Built as TEXT, not via `JSON.stringify`: stringify turns `Infinity` into
    // `null`, which the guard would reject for the wrong reason and let this
    // test pass vacuously. `1e309` is legal JSON that parses to `Infinity`.
    const raw = `{"schemaVersion":1,"transport":"channel","pid":1,"cliPath":"/bin/agentmonitors","execPath":"/bin/node","version":"1.0.0","home":"/home/me","dataRoot":"/home/me/.local/share","workspacePath":"${WORKSPACE}","socketPath":"${SOCKET}","startedAt":"2026-07-19T00:00:00.000Z","updatedAt":"2026-07-19T00:00:00.000Z","ttlMs":1e309}`;
    // Guard the guard: prove the fixture really does parse to a non-finite
    // lease, so a failure here means the validation regressed, not the fixture.
    expect((JSON.parse(raw) as { ttlMs: number }).ttlMs).toBe(Infinity);

    writeFileSync(
      path.join(transportRegistryDir(), 'channel-immortal.json'),
      raw,
    );
    // Rejected at the guard, so it never reaches the health surface at all.
    expect(readTransportHeartbeats()).toEqual([]);
  });

  it('rejects a non-numeric ttl', () => {
    expect(isTransportHeartbeat({ ...valid, ttlMs: '30s' })).toBe(false);
  });

  it('rejects a non-string optional field rather than ignoring it', () => {
    expect(isTransportHeartbeat({ ...valid, hostSessionId: 7 })).toBe(false);
  });

  // 006 §4.5.2: the channel route is evidence `doctor` reports, so a malformed
  // one must not pass as a valid record (it could read as "confirmed").
  it('accepts a well-formed channel route and rejects a malformed one', () => {
    const channel = { ...valid, transport: 'channel' };
    expect(
      isTransportHeartbeat({
        ...channel,
        channelRoute: {
          state: 'confirmed',
          evidence: 'confirmed-push',
          lastConfirmedAt: '2026-07-19T00:00:00.000Z',
        },
      }),
    ).toBe(true);
    expect(
      isTransportHeartbeat({
        ...channel,
        channelRoute: { state: 'unproven', evidence: 'unconfirmed-push' },
      }),
    ).toBe(true);
    for (const channelRoute of [
      'confirmed',
      { state: 'maybe', evidence: 'no-push-yet' },
      { state: 'confirmed', evidence: 'trust-me' },
      { state: 'confirmed', evidence: 'confirmed-push', lastConfirmedAt: 1 },
    ]) {
      expect(isTransportHeartbeat({ ...channel, channelRoute })).toBe(false);
    }
  });

  it.each([
    {
      state: 'confirmed',
      evidence: 'no-transcript',
      lastConfirmedAt: '2026-07-19T00:00:00.000Z',
    },
    { state: 'confirmed', evidence: 'confirmed-push' },
    {
      state: 'confirmed',
      evidence: 'confirmed-push',
      lastConfirmedAt: 'unknown',
    },
    {
      state: 'unproven',
      evidence: 'confirmed-push',
      lastConfirmedAt: '2026-07-19T00:00:00.000Z',
    },
  ])(
    'rejects inconsistent channel confirmation evidence %j',
    (channelRoute) => {
      expect(
        isTransportHeartbeat({ ...valid, transport: 'channel', channelRoute }),
      ).toBe(false);
    },
  );
});

describe('writeTransportHeartbeat lastDeliveryAt merge (issue #425 review)', () => {
  it('preserves a prior lastDeliveryAt across a refresh that omits it', () => {
    // Simulates the hook transport: a fresh process per prompt writes a
    // record BEFORE it knows whether anything will be delivered, then
    // (maybe) a second write records the delivery. Before this fix, the
    // first write's whole-record overwrite erased the second write's
    // `lastDeliveryAt` on the very next prompt.
    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      lastDeliveryAt: new Date('2026-07-19T10:00:00.000Z'),
    });
    expect(readTransportHeartbeats()[0]?.lastDeliveryAt).toBe(
      '2026-07-19T10:00:00.000Z',
    );

    // A later refresh with nothing new to report (an empty prompt) omits
    // `lastDeliveryAt` entirely.
    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
    });

    expect(readTransportHeartbeats()[0]?.lastDeliveryAt).toBe(
      '2026-07-19T10:00:00.000Z',
    );
  });

  it('lets an explicit lastDeliveryAt override whatever was on disk', () => {
    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      lastDeliveryAt: new Date('2026-07-19T10:00:00.000Z'),
    });

    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      lastDeliveryAt: new Date('2026-07-19T11:00:00.000Z'),
    });

    expect(readTransportHeartbeats()[0]?.lastDeliveryAt).toBe(
      '2026-07-19T11:00:00.000Z',
    );
  });

  it('has no lastDeliveryAt to preserve on the very first write', () => {
    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
    });
    expect(readTransportHeartbeats()[0]?.lastDeliveryAt).toBeUndefined();
  });
});

describe('heartbeat key collisions (issue #425 review)', () => {
  it('never collides two host session ids whose sanitized forms would match', () => {
    // `run:1` and `run_1` both collapse to the cleaned prefix `run_1` under
    // the sanitizer's allowlist — without a hash suffix, the second write
    // would silently clobber the first's file, and a reader would then judge
    // the WRONG session's binding.
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'run:1',
    });
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'run_1',
    });

    const ids = readTransportHeartbeats()
      .map((record) => record.hostSessionId)
      .sort();
    expect(ids).toEqual(['run:1', 'run_1']);
  });

  it('never collides two ids differing only past the 96-char truncation point', () => {
    const prefix = 'a'.repeat(100);
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: `${prefix}-first`,
    });
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: `${prefix}-second`,
    });

    const ids = readTransportHeartbeats()
      .map((record) => record.hostSessionId)
      .sort();
    expect(ids).toEqual([`${prefix}-first`, `${prefix}-second`]);
  });
});

describe('opportunistic registry GC (issue #425 review)', () => {
  it('retains a stale channel record throughout the reap protection window', () => {
    markChannelWriterGone();
    const now = new Date('2026-07-19T11:00:00.000Z');
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      now,
    });
    const deadline =
      now.getTime() +
      2 * CHANNEL_HEARTBEAT_TTL_MS +
      CHANNEL_HEARTBEAT_TTL_MS / 3;
    reapExpiredHeartbeats(new Date(deadline - 1));
    expect(readTransportHeartbeats()).toHaveLength(1);
    reapExpiredHeartbeats(new Date(deadline + 1));
    expect(readTransportHeartbeats()).toHaveLength(0);
  });
  it('reaps an expired-past-TTL record from disk while still reporting it for THIS read', () => {
    markChannelWriterGone();
    const writtenAt = new Date('2026-07-19T11:00:00.000Z');
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'host-1',
      ttlMs: 30_000,
      now: writtenAt,
    });

    // Well past the 30s lease — simulates an uncleanly-killed process (SIGKILL,
    // host crash) that never called `removeTransportHeartbeat`.
    const readAt = new Date('2026-07-19T12:00:00.000Z');

    // A READ NEVER REAPS (issue #425 review). Repeated reads keep returning
    // the dead record, so a lapsed transport keeps reporting the failure on
    // every health check instead of the diagnostic erasing its own evidence.
    for (const pass of [1, 2, 3]) {
      const records = readTransportHeartbeats();
      expect(records, `read #${String(pass)}`).toHaveLength(1);
      expect(records[0]?.hostSessionId).toBe('host-1');
    }

    // Only the WRITE path reaps — a live process re-registering is the real
    // reconciliation event, not a bystander looking at the registry.
    reapExpiredHeartbeats(readAt);
    expect(readTransportHeartbeats()).toHaveLength(0);
  });

  it.each([80_000, -120_000])(
    'retains a live channel during another heartbeat write after a %i ms clock step',
    (step) => {
      const now = new Date('2026-12-09T12:00:00Z');
      writeTransportHeartbeat({
        transport: 'channel',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        now,
      });
      writeTransportHeartbeat({
        transport: 'hook',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        now: new Date(now.getTime() + step),
      });
      expect(
        readTransportHeartbeats()
          .map(({ transport }) => transport)
          .sort(),
      ).toEqual(['channel', 'hook']);

      markChannelWriterGone();
      reapExpiredHeartbeats(new Date(now.getTime() + step));
      expect(
        readTransportHeartbeats().some(
          ({ transport }) => transport === 'channel',
        ),
      ).toBe(false);
    },
  );

  it('does not reap a record that is still within its lease', () => {
    const writtenAt = new Date('2026-07-19T11:00:00.000Z');
    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      now: writtenAt,
    });

    const soonAfter = new Date('2026-07-19T11:00:05.000Z');
    reapExpiredHeartbeats(soonAfter);
    expect(readTransportHeartbeats()).toHaveLength(1);
    reapExpiredHeartbeats(soonAfter);
    expect(readTransportHeartbeats()).toHaveLength(1);
  });

  it('also reaps opportunistically on a write, not only a read', () => {
    // A channel poll writes its OWN heartbeat every ~3s regardless of whether
    // anything ever calls `readTransportHeartbeats` — relying solely on reads
    // to reap OTHER transports' expired records would leave them sitting
    // until the next `doctor` run.
    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      ttlMs: 1_000,
      now: new Date('2026-07-19T11:00:00.000Z'),
    });

    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      hostSessionId: 'host-2',
      now: new Date('2026-07-19T11:05:00.000Z'),
    });

    const records = readTransportHeartbeats();
    expect(records.map((record) => record.transport).sort()).toEqual([
      'channel',
    ]);
  });
});

describe('isHeartbeatStale', () => {
  const base = {
    schemaVersion: 1 as const,
    transport: 'channel' as const,
    pid: 1,
    cliPath: '',
    execPath: '',
    version: '1.0.0',
    home: '/h',
    dataRoot: '/d',
    workspacePath: WORKSPACE,
    socketPath: SOCKET,
    startedAt: '2026-07-19T11:00:00.000Z',
    ttlMs: 30_000,
  };

  it('is fresh within the lease', () => {
    expect(
      isHeartbeatStale(
        { ...base, updatedAt: '2026-07-19T12:00:00.000Z' },
        new Date('2026-07-19T12:00:20.000Z'),
      ),
    ).toBe(false);
  });

  it('is stale past the lease', () => {
    expect(
      isHeartbeatStale(
        { ...base, updatedAt: '2026-07-19T12:00:00.000Z' },
        new Date('2026-07-19T12:00:31.000Z'),
      ),
    ).toBe(true);
  });

  it('honors a channel ttl above the default and below the cap', () => {
    expect(
      isHeartbeatStale(
        {
          ...base,
          ttlMs: 60_000,
          updatedAt: '2026-07-19T12:00:00.000Z',
        },
        new Date('2026-07-19T12:01:00.000Z'),
      ),
    ).toBe(false);
  });

  it('treats an unparseable timestamp as stale', () => {
    expect(
      isHeartbeatStale({ ...base, updatedAt: 'whenever' }, new Date()),
    ).toBe(true);
  });

  // Regression: a FUTURE `updatedAt` (clock skew or a corrupt/forged record)
  // used to be treated as fresh forever — `now - updatedAt` is negative, so it
  // is never `> ttlMs` no matter how far in the future the record claims to be.
  // That blocked opportunistic GC (`readTransportHeartbeats` never reaped it)
  // and let `doctor` report a dead transport as `running` indefinitely (issue
  // #425 review, round 4).
  it('treats a far-future updatedAt as stale, not fresh forever', () => {
    expect(
      isHeartbeatStale(
        { ...base, updatedAt: '2026-07-20T12:00:00.000Z' },
        new Date('2026-07-19T12:00:00.000Z'),
      ),
    ).toBe(true);
  });

  it('tolerates a few seconds of future clock skew as fresh', () => {
    expect(
      isHeartbeatStale(
        { ...base, updatedAt: '2026-07-19T12:00:02.000Z' },
        new Date('2026-07-19T12:00:00.000Z'),
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The transport registry is owner-only, even under a permissive umask (issue
// #425 review, round 3). Every record it holds names a workspace path, a
// socket path, and — for `channel` — a host session id; a world-readable
// registry directory would leak all of that to any local user. POSIX-only
// (modes are meaningless on win32), matching the daemon-IPC-artifacts suite's
// convention (`daemon-ipc.test.ts`).
// ---------------------------------------------------------------------------
const mode = (p: string): number => statSync(p).mode & 0o777;

describe.skipIf(process.platform === 'win32')(
  'transport registry directory is owner-only (issue #425 review)',
  () => {
    let originalUmask: number;

    beforeEach(() => {
      originalUmask = process.umask(0o000);
    });

    afterEach(() => {
      process.umask(originalUmask);
    });

    it('creates a missing registry directory 0700 even under umask 000', () => {
      writeTransportHeartbeat({
        transport: 'channel',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        now: new Date('2026-07-19T12:00:00.000Z'),
      });

      expect(mode(transportRegistryDir())).toBe(0o700);
    });

    it('tightens a pre-existing, permissively-created registry directory', () => {
      // Simulate a registry directory left behind by an older build that used
      // a raw `mkdirSync` (no explicit mode) under a permissive umask.
      mkdirSync(transportRegistryDir(), { recursive: true });
      chmodSync(transportRegistryDir(), 0o777);
      expect(mode(transportRegistryDir())).toBe(0o777);

      writeTransportHeartbeat({
        transport: 'hook',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        now: new Date('2026-07-19T12:00:00.000Z'),
      });

      expect(mode(transportRegistryDir())).toBe(0o700);
    });
  },
);

// ---------------------------------------------------------------------------
// The temp-file write must not follow a pre-planted symlink at its
// deterministic path (issue #425 review, round 4). The registry directory
// predates the 0700 migration in some installs, so a symlink planted there
// while it was still permissive must not let a later refresh overwrite
// whatever that symlink points at.
// ---------------------------------------------------------------------------
describe.skipIf(process.platform === 'win32')(
  'writeTransportHeartbeat does not follow a planted symlink at the temp path (issue #425 review)',
  () => {
    it('removes a pre-planted symlink at the temp path instead of following it', () => {
      // Establish the real target file and learn its exact on-disk name.
      writeTransportHeartbeat({
        transport: 'hook',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        now: new Date('2026-07-19T12:00:00.000Z'),
      });
      const [recordName] = readdirSync(transportRegistryDir()).filter((name) =>
        name.startsWith('hook-'),
      );
      if (recordName === undefined) throw new Error('no hook record written');
      const target = path.join(transportRegistryDir(), recordName);
      const tmpPath = `${target}.${String(process.pid)}.tmp`;

      // Plant a symlink at the deterministic temp path, pointing at an
      // unrelated "victim" file outside the registry — exactly what an
      // attacker with write access during the pre-migration permissive window
      // could have left behind.
      const victim = path.join(dataHome, 'victim.txt');
      writeFileSync(victim, 'do-not-overwrite');
      symlinkSync(victim, tmpPath);

      writeTransportHeartbeat({
        transport: 'hook',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
        now: new Date('2026-07-19T12:05:00.000Z'),
      });

      // The victim file must be untouched — a plain `writeFileSync(tmpPath,
      // ...)` would have followed the symlink and clobbered it.
      expect(readFileSync(victim, 'utf-8')).toBe('do-not-overwrite');
      // The real record still refreshed correctly.
      const record: unknown = JSON.parse(readFileSync(target, 'utf-8'));
      expect(isTransportHeartbeat(record)).toBe(true);
      if (!isTransportHeartbeat(record)) throw new Error('unreachable');
      expect(record.updatedAt).toBe('2026-07-19T12:05:00.000Z');
      // The symlink at the temp path was consumed (rm'd, then recreated as a
      // real file which was renamed away) rather than left dangling.
      expect(() => statSync(tmpPath)).toThrow();
    });
  },
);

describe('readTransportHeartbeatsResult (PR #461 finding 1)', () => {
  it.skipIf(process.platform === 'win32')(
    'refuses to read an insecure registry directory',
    () => {
      mkdirSync(transportRegistryDir(), { recursive: true, mode: 0o700 });
      chmodSync(transportRegistryDir(), 0o777);
      expect(readTransportHeartbeatsResult()).toEqual({
        records: [],
        newerSchemaPresent: false,
        readFailed: true,
      });
    },
  );
  it('reports readFailed: false and an empty list when the registry directory has never been created', () => {
    expect(readTransportHeartbeatsResult()).toEqual({
      records: [],
      newerSchemaPresent: false,
      readFailed: false,
    });
  });

  it('reports readFailed: false when the registry exists but is empty', () => {
    mkdirSync(transportRegistryDir(), { recursive: true, mode: 0o700 });
    expect(readTransportHeartbeatsResult()).toEqual({
      records: [],
      newerSchemaPresent: false,
      readFailed: false,
    });
  });

  it('reports readFailed: true when the registry directory itself cannot be listed', () => {
    // Replace the registry directory with a plain file: `readdirSync` on a
    // non-directory throws `ENOTDIR`, the same shape of failure as a
    // permissions error (EACCES) or a too-many-open-files error (EMFILE) — all
    // are "the directory listing failed", which is exactly the case this
    // result must distinguish from "the directory listing succeeded and found
    // nothing".
    mkdirSync(path.dirname(transportRegistryDir()), { recursive: true });
    writeFileSync(transportRegistryDir(), 'not a directory', 'utf-8');

    expect(readTransportHeartbeatsResult()).toEqual({
      records: [],
      newerSchemaPresent: false,
      readFailed: true,
    });
  });

  it('a single corrupt FILE inside a readable registry is skipped, not a registry-level read failure', () => {
    mkdirSync(transportRegistryDir(), { recursive: true });
    writeFileSync(
      path.join(transportRegistryDir(), 'channel-corrupt.json'),
      'not json',
      'utf-8',
    );
    writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
    });

    const result = readTransportHeartbeatsResult();
    expect(result.readFailed).toBe(false);
    expect(result).not.toHaveProperty('unreadableChannelRecord');
    expect(result.records).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports an unreadable channel file and a newer format in the same readable registry',
    () => {
      writeTransportHeartbeat({
        transport: 'channel',
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
      });
      const [name] = readdirSync(transportRegistryDir());
      if (!name) throw new Error('The channel heartbeat was not written');
      chmodSync(path.join(transportRegistryDir(), name), 0o000);
      writeFileSync(
        path.join(transportRegistryDir(), 'newer.json'),
        JSON.stringify({
          schemaVersion: TRANSPORT_HEARTBEAT_SCHEMA_VERSION + 1,
        }),
      );

      expect(readTransportHeartbeatsResult()).toEqual({
        records: [],
        newerSchemaPresent: true,
        readFailed: false,
        unreadableChannelRecord: true,
      });
    },
  );

  it('readTransportHeartbeats() stays contract-unchanged: [] on a directory-level read failure', () => {
    mkdirSync(path.dirname(transportRegistryDir()), { recursive: true });
    writeFileSync(transportRegistryDir(), 'not a directory', 'utf-8');

    expect(readTransportHeartbeats()).toEqual([]);
  });
});

describe('heartbeat binding', () => {
  const heartbeatMatchesBinding = (
    record: TransportHeartbeat,
    binding: { workspacePath: string; socketPath: string },
  ) => heartbeatBindingMismatch(record, binding) === undefined;

  function heartbeat(
    overrides: Partial<TransportHeartbeat> = {},
  ): TransportHeartbeat {
    return {
      schemaVersion: TRANSPORT_HEARTBEAT_SCHEMA_VERSION,
      transport: 'channel',
      pid: 1234,
      cliPath: '/usr/local/bin/agentmonitors',
      execPath: process.execPath,
      version: '9.9.9',
      home: '/home/test',
      dataRoot: dataHome,
      workspacePath: WORKSPACE,
      socketPath: SOCKET,
      startedAt: '2026-07-19T12:00:00.000Z',
      updatedAt: '2026-07-19T12:00:00.000Z',
      ttlMs: CHANNEL_HEARTBEAT_TTL_MS,
      ...overrides,
    };
  }

  it('matches when workspacePath and socketPath are identical', () => {
    expect(
      heartbeatMatchesBinding(heartbeat(), {
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
      }),
    ).toBe(true);
  });

  it('stores an absolute channel socket using the writer working directory', () => {
    const socket = path.join(dataHome, 'daemon.sock');
    writeFileSync(socket, '');
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: dataHome,
      socketPath: path.relative(process.cwd(), socket),
      hostSessionId: 'relative-socket',
    });
    const stored = readTransportHeartbeats()[0]?.socketPath ?? '';
    expect(path.isAbsolute(stored)).toBe(true);
    expect(realpathSync.native(stored)).toBe(realpathSync.native(socket));
  });

  const matchAliases = resolveChannelBindingAliases;
  async function eligibleHeartbeats(
    records: TransportHeartbeat[],
    binding: Parameters<typeof resolveChannelHeartbeatBindings>[1],
    resolveAliases: Parameters<
      typeof resolveChannelHeartbeatBindings
    >[2] = matchAliases,
    now = new Date('2026-07-19T12:00:00.000Z'),
  ) {
    const mayProtect = await resolveChannelHeartbeatBindings(
      records,
      binding,
      resolveAliases,
    );
    return records.filter((record) => mayProtect(record, now));
  }

  it.skipIf(process.platform === 'win32').each([true, false])(
    'follows a symlink before resolving a socket parent component (exists: %s)',
    async (exists) => {
      const workspace = path.join(dataHome, 'workspace');
      const nested = path.join(workspace, 'nested');
      const alias = path.join(dataHome, 'alias');
      mkdirSync(nested, { recursive: true });
      symlinkSync(nested, alias);
      const socket = path.join(workspace, 'daemon.sock');
      const socketThroughAlias = `${alias}/../daemon.sock`;
      if (exists) writeFileSync(socket, '');

      const record = heartbeat({ socketPath: socketThroughAlias });
      const binding = { workspacePath: WORKSPACE, socketPath: socket };
      expect(heartbeatMatchesBinding(record, binding)).toBe(true);
      await expect(eligibleHeartbeats([record], binding)).resolves.toEqual([
        record,
      ]);
      expect(
        writeTransportHeartbeat({
          transport: 'channel',
          workspacePath: workspace,
          socketPath: socketThroughAlias,
          hostSessionId: 'parent-component',
        })?.socketPath,
      ).toBe(socketThroughAlias);
    },
  );

  it('keeps a channel attached through symlinked workspace and socket paths', () => {
    const real = path.join(dataHome, 'real');
    const link = path.join(dataHome, 'link');
    mkdirSync(real);
    symlinkSync(real, link);
    const socket = path.join(real, 'daemon.sock');
    writeFileSync(socket, 'socket identity');
    const attached = heartbeatMatchesBinding(
      heartbeat({
        workspacePath: link,
        socketPath: path.join(link, 'daemon.sock'),
      }),
      { workspacePath: real, socketPath: socket },
    );
    expect(
      shouldReap({
        openCount: 0,
        channelAttached: attached,
        hasSeenSession: true,
        idleSince: 0,
        now: 100_000,
        reapAfterMs: 40_000,
        bootGraceMs: 0,
      }).reap,
    ).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'skips sockets for distinct workspaces and shares asynchronous alias lookups per scan',
    async () => {
      const workspacePath = path.join(dataHome, 'workspace');
      const socketPath = path.join(workspacePath, 'daemon.sock');
      const alias = path.join(dataHome, 'alias');
      const socketAlias = path.join(alias, 'alternate.sock');
      mkdirSync(workspacePath);
      symlinkSync(workspacePath, alias);
      writeFileSync(socketPath, 'socket identity');
      symlinkSync(socketPath, socketAlias);
      const same = heartbeat({ workspacePath, socketPath });
      const aliased = heartbeat({
        workspacePath: alias,
        socketPath: socketAlias,
      });
      const others = Array.from({ length: 100 }, (_, i) => {
        const other = path.join(dataHome, `other-${String(i)}`);
        return heartbeat({
          workspacePath: other,
          socketPath: path.join(dataHome, `other-${String(i)}.sock`),
        });
      });
      const native = vi.spyOn(realpathSync, 'native');
      // The 50 ms lookup budget is covered by the time-budget tests below.
      // Here a loaded host must not exhaust it, so freeze the lookup clock and
      // stall every real lookup by 1 ms to prove the result ignores wall time.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });
      const realRealpath = fsPromises.realpath;
      const stall = new Int32Array(new SharedArrayBuffer(4));
      const asyncRealpath = vi
        .spyOn(fsPromises, 'realpath')
        .mockImplementation((async (
          ...args: Parameters<typeof realRealpath>
        ) => {
          Atomics.wait(stall, 0, 0, 1);
          return realRealpath(...args);
        }) as typeof realRealpath);
      const wrongSocket = heartbeat({
        workspacePath,
        socketPath: path.join(workspacePath, 'different.sock'),
      });
      const scans = () =>
        eligibleHeartbeats(
          [same, same, aliased, aliased, wrongSocket, ...others],
          { workspacePath, socketPath },
          matchAliases,
        );
      await expect(scans()).resolves.toEqual([same, same, aliased, aliased]);
      expect(native).not.toHaveBeenCalled();
      const otherSockets = new Set(others.map((record) => record.socketPath));
      expect(
        asyncRealpath.mock.calls.filter(([candidate]) =>
          otherSockets.has(String(candidate)),
        ),
      ).toHaveLength(0);
      for (const value of [workspacePath, socketPath, alias, socketAlias]) {
        expect(
          asyncRealpath.mock.calls.filter(([candidate]) => candidate === value),
        ).toHaveLength(1);
      }
      await expect(scans()).resolves.toHaveLength(4);
      expect(
        asyncRealpath.mock.calls.filter(([candidate]) => candidate === alias),
      ).toHaveLength(2);
    },
  );

  it('keeps a binding beyond the record budget unresolved', async () => {
    const workspacePath = path.join(dataHome, 'workspace');
    const socketPath = path.join(workspacePath, 'daemon.sock');
    const workspaceAlias = path.join(dataHome, 'workspace-alias');
    const socketAlias = path.join(dataHome, 'socket-alias');
    const binding = { workspacePath, socketPath };
    const record = heartbeat({
      workspacePath: workspaceAlias,
      socketPath: socketAlias,
    });
    const others = Array.from({ length: 256 }, (_, index) =>
      heartbeat({
        workspacePath: path.join(dataHome, `unrelated-${String(index)}`),
        socketPath: path.join(dataHome, `socket-${String(index)}`),
      }),
    );
    vi.spyOn(fsPromises, 'realpath').mockImplementation(async (input) =>
      input === workspaceAlias
        ? workspacePath
        : input === socketAlias
          ? socketPath
          : String(input),
    );
    const batches = vi.fn(matchAliases);

    const mayProtect = await resolveChannelHeartbeatBindings(
      [...others, record],
      binding,
      batches,
    );
    expect(batches).toHaveBeenCalledOnce();
    expect(batches.mock.calls[0]?.[0]).toHaveLength(256);
    const now = new Date(record.updatedAt);
    expect(
      others.slice(0, 1).filter((other) => mayProtect(other, now)),
    ).toEqual([]);
    expect(mayProtect(record, now)).toBe(true);
    expect(mayProtect(record, new Date(now.getTime() + record.ttlMs + 1))).toBe(
      false,
    );
  });

  it('keeps a fresh alias beyond the time budget eligible', async () => {
    const workspacePath = path.join(dataHome, 'workspace');
    const socketPath = path.join(workspacePath, 'daemon.sock');
    const binding = { workspacePath, socketPath };
    const stalled = heartbeat({
      ...binding,
      workspacePath: path.join(dataHome, 'stalled'),
    });
    const healthy = heartbeat({
      ...binding,
      workspacePath: path.join(dataHome, 'healthy'),
    });
    const pending = Promise.withResolvers<string>();
    vi.spyOn(fsPromises, 'realpath').mockImplementation(async (input) =>
      input === stalled.workspacePath
        ? pending.promise
        : input === healthy.workspacePath
          ? workspacePath
          : String(input),
    );
    vi.useFakeTimers();
    const eligible = eligibleHeartbeats(
      [stalled, healthy],
      binding,
      matchAliases,
    );
    try {
      await vi.advanceTimersByTimeAsync(50);
      await expect(eligible).resolves.toEqual([stalled, healthy]);
    } finally {
      pending.resolve(stalled.workspacePath);
      vi.useRealTimers();
    }
  });

  it.each(['workspacePath', 'socketPath'] as const)(
    'keeps a timed-out %s alias unresolved and reports the outstanding lookup',
    async (field) => {
      const workspacePath = path.join(dataHome, 'workspace');
      const socketPath = path.join(workspacePath, 'daemon.sock');
      const binding = { workspacePath, socketPath };
      const exact = heartbeat(binding);
      const aliasPath = `${path.dirname(binding[field])}${path.sep}.${path.sep}${path.basename(binding[field])}`;
      const alias = heartbeat({ ...binding, [field]: aliasPath });
      const { promise: pendingLookup, resolve } =
        Promise.withResolvers<string>();
      vi.spyOn(fsPromises, 'realpath').mockImplementation(async (value) =>
        value === aliasPath ? pendingLookup : String(value),
      );
      vi.useFakeTimers();
      let matched: TransportHeartbeat[] | undefined;
      const matches = eligibleHeartbeats(
        [exact, alias],
        binding,
        async (records, target) => {
          const result = await resolveChannelBindingAliases(records, target);
          expect(result).toEqual({
            matches: [],
            mismatches: [],
            abandon: true,
          });
          return result;
        },
      ).then((records) => {
        matched = records;
      });
      try {
        await vi.advanceTimersByTimeAsync(50);
        expect(matched).toEqual([exact, alias]);

        resolve(path.join(dataHome, 'different-identity'));
        await vi.advanceTimersByTimeAsync(0);
        await expect(
          eligibleHeartbeats([exact, alias], binding),
        ).resolves.toEqual([exact]);
      } finally {
        resolve(binding[field]);
        vi.useRealTimers();
        await matches;
      }
    },
  );

  it('compares missing paths by their resolved spelling without throwing', () => {
    const missing = path.join(dataHome, 'missing');
    expect(
      heartbeatMatchesBinding(
        heartbeat({ workspacePath: missing, socketPath: missing }),
        {
          workspacePath: path.join(dataHome, '.', 'missing'),
          socketPath: missing,
        },
      ),
    ).toBe(true);
  });

  it('derives bounded channel protection from the declared lease and rejects invalid timestamps', () => {
    const now = new Date('2026-07-19T12:01:00.000Z');
    expect(channelReapProtectionUntil(heartbeat(), now)).toBe(
      Date.parse('2026-07-19T12:00:00.000Z') +
        2 * CHANNEL_HEARTBEAT_TTL_MS +
        Math.floor(CHANNEL_HEARTBEAT_TTL_MS / 3),
    );
    expect(
      channelReapProtectionUntil(heartbeat({ updatedAt: 'bad' }), now),
    ).toBeUndefined();
    expect(
      channelReapProtectionUntil(
        heartbeat({ updatedAt: '2099-01-01T00:00:00.000Z' }),
        now,
      ),
    ).toBeUndefined();
    expect(
      channelReapProtectionUntil(heartbeat({ transport: 'hook' }), now),
    ).toBeUndefined();
  });

  it('keeps a stale matching channel from reaping until its grace expires', () => {
    const record = heartbeat();
    const now =
      Date.parse(record.updatedAt) +
      CHANNEL_HEARTBEAT_TTL_MS +
      CHANNEL_HEARTBEAT_TTL_MS / 3;
    expect(
      heartbeatMatchesBinding(record, {
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
      }),
    ).toBe(true);
    const until = channelReapProtectionUntil(record, new Date(now));
    expect(until).toBeDefined();
    if (until === undefined) throw new Error('missing channel protection');
    const input = {
      openCount: 0,
      channelAttached: false,
      channelProtectedUntil: until,
      hasSeenSession: true,
      idleSince: now - 1000,
      now,
      reapAfterMs: 1,
      bootGraceMs: 0,
    };
    expect(shouldReap(input).reap).toBe(false);
    expect(shouldReap({ ...input, now: until }).reap).toBe(true);
  });

  it('anchors a channel lease after a backward clock correction to observation time', () => {
    const record = heartbeat();
    const now = new Date(Date.parse(record.updatedAt) - 6_000);
    expect(isHeartbeatStale(record, now)).toBe(false);
    expect(channelReapProtectionUntil(record, now)).toBe(
      now.getTime() + 2 * CHANNEL_HEARTBEAT_TTL_MS + 10_000,
    );
  });

  it('keeps a channel record through cleanup after a backward clock correction', () => {
    const record = heartbeat();
    writeTransportHeartbeat({
      transport: 'channel',
      workspacePath: record.workspacePath,
      socketPath: record.socketPath,
      hostSessionId: 'clock-correction',
      now: new Date(record.updatedAt),
    });
    reapExpiredHeartbeats(new Date(Date.parse(record.updatedAt) - 6_000));
    expect(readTransportHeartbeats()).toHaveLength(1);
  });

  it('bounds an oversized current-schema channel lease without changing hook TTLs', () => {
    const record = heartbeat({ ttlMs: 1e20 });
    const writtenAt = Date.parse(record.updatedAt);
    const maxTtl = 3 * CHANNEL_HEARTBEAT_TTL_MS;
    const grace = CHANNEL_HEARTBEAT_TTL_MS + 10_000;
    expect(channelReapProtectionUntil(record, new Date(writtenAt))).toBe(
      writtenAt + maxTtl + grace,
    );
    const now = new Date(writtenAt + maxTtl + 1);
    expect(isHeartbeatStale(record, now)).toBe(true);
    expect(isHeartbeatStale({ ...record, transport: 'hook' }, now)).toBe(false);
  });

  it('matches through a trailing slash on either side', () => {
    expect(
      heartbeatMatchesBinding(heartbeat({ workspacePath: `${WORKSPACE}/` }), {
        workspacePath: WORKSPACE,
        socketPath: SOCKET,
      }),
    ).toBe(true);
    expect(
      heartbeatMatchesBinding(heartbeat(), {
        workspacePath: `${WORKSPACE}/`,
        socketPath: SOCKET,
      }),
    ).toBe(true);
  });

  it('matches through `.`/`..` segments that resolve to the same path', () => {
    expect(
      heartbeatMatchesBinding(
        heartbeat({ workspacePath: `${WORKSPACE}/nested/../` }),
        { workspacePath: `${WORKSPACE}/`, socketPath: SOCKET },
      ),
    ).toBe(true);
  });

  it('does not match a different workspacePath', () => {
    expect(
      heartbeatMatchesBinding(heartbeat(), {
        workspacePath: '/repos/other',
        socketPath: SOCKET,
      }),
    ).toBe(false);
  });

  it('does not match a different socketPath, even with the same workspacePath', () => {
    expect(
      heartbeatMatchesBinding(heartbeat(), {
        workspacePath: WORKSPACE,
        socketPath: '/tmp/other-daemon.sock',
      }),
    ).toBe(false);
  });
});
