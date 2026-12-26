/** Recovery of a source start left armed by a process that died (002 §2.2, issue #886). */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceRegistry } from '../observation/registry.js';
import { readProcessStartIdentity } from '../process/process-table.js';
import { createDb } from '../storage/db.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';
import { storeWriter } from './store-writer.js';

const INTERVAL_MS = 1_000;
const TEN_MINUTES_MS = 10 * 60_000;
/** Any process that outlives the test and is not this one. */
const otherPid = process.ppid;

let workspace: string;
let monitors: string;

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), 'armed-reservation-'));
  monitors = path.join(workspace, 'monitors');
  mkdirSync(path.join(monitors, 'm'), { recursive: true });
  writeFileSync(
    path.join(monitors, 'm', 'MONITOR.md'),
    '---\nwatch:\n  type: fixture\ncadence:\n  interval: 1s\n---\nReport changes.\n',
  );
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

function open(observe = vi.fn(() => Promise.resolve({ observations: [] }))) {
  const registry = new SourceRegistry();
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    observe,
  });
  const store = new RuntimeStore(createDb(path.join(workspace, 'runtime.db')));
  const runtime = new AgentMonitorRuntime(store, registry, []);
  return {
    observe,
    db: storeWriter(store),
    tick: () => runtime.tick(monitors, workspace),
  };
}

/** Poll once, then leave the row as a process killed while arming would. */
async function leaveArmed(pid: number, reservation: string): Promise<void> {
  const { db, tick } = open();
  await tick();
  expect(
    db
      .prepare(
        'UPDATE monitor_acquisition SET dispatching = ?, reservation = ?',
      )
      .run(pid, reservation).changes,
  ).toBe(1);
}

/** Source calls over `ticks` checks one interval apart, after a restart. */
async function callsAfterRestart(ticks: number): Promise<number> {
  const { observe, tick } = open();
  for (let index = 0; index < ticks; index++) {
    vi.setSystemTime(Date.now() + INTERVAL_MS);
    await tick();
  }
  return observe.mock.calls.length;
}

describe('armed reservation recovery', () => {
  it.each([
    ['this PID, written by an older version', process.pid, 'token'],
    ['this PID, with another start identity', process.pid, 'token@other'],
    ['a live PID now used by another process', otherPid, 'token@other'],
  ])('starts a fresh cooldown for %s', async (_name, pid, reservation) => {
    await leaveArmed(pid, reservation);
    // The first check starts the cooldown; the next two poll.
    expect(await callsAfterRestart(3)).toBe(2);
  });

  it('keeps excluding a live process that still holds its reservation', async () => {
    const identity = readProcessStartIdentity(otherPid);
    expect(identity).toEqual(expect.any(String));
    await leaveArmed(otherPid, `token@${String(identity)}`);
    expect(await callsAfterRestart(2)).toBe(0);
    vi.setSystemTime(Date.now() + 2 * TEN_MINUTES_MS);
    expect(await callsAfterRestart(2)).toBe(0);
  });

  it('trusts a live PID without an identity for ten minutes only', async () => {
    await leaveArmed(otherPid, 'token');
    expect(await callsAfterRestart(2)).toBe(0);
    vi.setSystemTime(new Date('2026-06-01T12:09:58Z'));
    expect(await callsAfterRestart(1)).toBe(0);
    // 12:10:00 starts the cooldown, 12:10:01 polls.
    expect(await callsAfterRestart(2)).toBe(1);
  });

  it('records the start identity while arming', async () => {
    const reservations: unknown[] = [];
    const { db, tick } = open();
    db.function('on_arm', (reservation) => {
      reservations.push(reservation);
      return 0;
    });
    db.exec(`
      CREATE TEMP TRIGGER armed AFTER INSERT ON monitor_acquisition
      WHEN NEW.dispatching > 0 BEGIN SELECT on_arm(NEW.reservation); END;
    `);
    await tick();
    expect(reservations).toEqual([expect.stringMatching(/^[0-9A-Z]{26}@/)]);
    expect(String(reservations[0]).slice(27)).toBe(
      readProcessStartIdentity(process.pid),
    );
  });

  it('recovers in the same process when the final write of a start failed', async () => {
    const { db, observe, tick } = open();
    db.exec(`
      CREATE TEMP TRIGGER fault BEFORE UPDATE ON monitor_acquisition
      WHEN NEW.dispatching = 0 BEGIN SELECT RAISE(ABORT, 'fault'); END;
    `);
    expect((await tick()).erroredObservations).toHaveLength(1);
    db.exec('DROP TRIGGER fault');
    vi.setSystemTime(Date.now() + INTERVAL_MS);
    await tick();
    vi.setSystemTime(Date.now() + INTERVAL_MS);
    await tick();
    expect(observe).toHaveBeenCalledTimes(2);
  });
});
