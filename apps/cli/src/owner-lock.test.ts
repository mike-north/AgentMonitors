/** Locks name their owner by PID and process start identity (008 §5, issue #536). */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readProcessStartIdentity } from '@agentmonitors/core';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireLock, lockOwnerAlive, releaseLock } from './daemon-ipc.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function lockDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'am-lock-'));
  dirs.push(dir);
  return path.join(dir, 'x.lock.d');
}

function plant(lock: string, owner: object): void {
  mkdirSync(lock);
  writeFileSync(path.join(lock, 'owner-planted'), JSON.stringify(owner));
}

const ownStart = readProcessStartIdentity(process.pid);
const identified = typeof ownStart === 'string';

describe('owner-identified locks', () => {
  it.runIf(identified)(
    'takes over a lock whose PID now names a different process',
    () => {
      const lock = lockDir();
      // The recorded owner exited and its PID was reused: the PID is live,
      // but its start identity differs.
      plant(lock, {
        pid: process.pid,
        start: `${String(ownStart)}-earlier`,
        acquiredAt: Date.now(),
      });
      expect(lockOwnerAlive(process.pid, `${String(ownStart)}-earlier`)).toBe(
        false,
      );
      expect(acquireLock(lock)).toBe(true);
      releaseLock(lock);
    },
  );

  it.runIf(identified)('yields to a live owner with the same identity', () => {
    const lock = lockDir();
    plant(lock, { pid: process.pid, start: ownStart, acquiredAt: Date.now() });
    expect(acquireLock(lock)).toBe(false);
    expect(readdirSync(lock)).toEqual(['owner-planted']);
  });

  it('takes over a lock whose owner has exited', () => {
    const lock = lockDir();
    plant(lock, { pid: 2 ** 22 + 7, start: null, acquiredAt: Date.now() });
    expect(acquireLock(lock)).toBe(true);
    releaseLock(lock);
  });

  it('takes over an expired lock even from a live owner', () => {
    const lock = lockDir();
    plant(lock, {
      pid: process.pid,
      start: ownStart ?? null,
      acquiredAt: Date.now() - 31_000,
    });
    expect(acquireLock(lock, { maxAgeMs: 30_000 })).toBe(true);
    releaseLock(lock);
  });

  it('judges an older release’s bare pid file by PID', () => {
    const lock = lockDir();
    mkdirSync(lock);
    writeFileSync(path.join(lock, 'pid'), String(process.pid));
    expect(acquireLock(lock)).toBe(false);
    writeFileSync(path.join(lock, 'pid'), '0');
    expect(acquireLock(lock)).toBe(true);
    releaseLock(lock);
  });

  it('takes an empty lock directory left by an interrupted release', () => {
    const lock = lockDir();
    mkdirSync(lock);
    expect(acquireLock(lock)).toBe(true);
    expect(acquireLock(lock)).toBe(false);
    releaseLock(lock);
    expect(acquireLock(lock)).toBe(true);
    releaseLock(lock);
  });

  it('releases only its own claim', () => {
    const lock = lockDir();
    expect(acquireLock(lock)).toBe(true);
    releaseLock(lock);
    plant(lock, {
      pid: process.pid,
      start: ownStart ?? null,
      acquiredAt: Date.now(),
    });
    // A second release from this process must not remove another owner.
    releaseLock(lock);
    expect(readdirSync(lock)).toEqual(['owner-planted']);
  });
});
