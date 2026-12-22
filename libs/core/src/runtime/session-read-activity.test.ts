/**
 * A headless consumer's reads of its own session keep it from going dormant
 * (002 §6.2, issue #808). Fake timers drive `Date` for the inactivity sweep.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

const START = new Date('2026-12-01T09:00:00Z').getTime();
const MINUTE = 60_000;

let root: string;
let runtime: AgentMonitorRuntime;
let store: RuntimeStore;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  root = mkdtempSync(path.join(tmpdir(), 'am-read-activity-'));
  store = new RuntimeStore(createDb(':memory:'));
  runtime = new AgentMonitorRuntime(store, new SourceRegistry());
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function open(hostSessionId = 'watcher') {
  return runtime.openSession({
    adapter: 'claude-code',
    hostSessionId,
    agentIdentity: 'watcher',
    hookStatePath: path.join(root, `${hostSessionId}.json`),
    workspacePath: root,
    registeredAt: new Date(),
  });
}

/** Move the clock to `minutes` after the start and run the sweep. */
async function tickAt(minutes: number): Promise<void> {
  vi.setSystemTime(START + minutes * MINUTE);
  await runtime.tick(root, root);
}

const reads = {
  list: (sessionId: string) => {
    runtime.listEvents({ sessionId, unreadOnly: true });
  },
  ack: (sessionId: string) => {
    runtime.acknowledgeSession(sessionId, []);
  },
};

describe.each(Object.entries(reads))(
  'events %s is session activity',
  (_name, read) => {
    it('keeps a polled session active while an unpolled one retires', async () => {
      const polled = open('polled');
      const silent = open('silent');

      for (let minutes = 29; minutes <= 6 * 60; minutes += 29) {
        await tickAt(minutes);
        read(polled.id);
      }

      expect(store.getSessionById(polled.id).status).toBe('active');
      expect(store.getSessionById(silent.id).status).toBe('dormant');

      await tickAt(6 * 60 + 61);
      expect(store.getSessionById(polled.id).status).toBe('dormant');
    });

    it('returns a session retired for inactivity to active', async () => {
      const session = open();
      await tickAt(31);
      expect(store.getSessionById(session.id).status).toBe('dormant');

      read(session.id);

      const revived = store.getSessionById(session.id);
      expect(revived.status).toBe('active');
      expect(revived.dormantAt).toBeUndefined();
      expect(revived.lastActiveAt).toEqual(new Date());
    });

    it('never revives an explicitly ended session', () => {
      const session = open();
      vi.setSystemTime(START + MINUTE);
      const ended = runtime.closeSession(session.id);
      vi.setSystemTime(START + 2 * MINUTE);

      read(session.id);

      expect(store.getSessionById(session.id)).toEqual(ended);
    });

    it('leaves a suspended session and a retired suspension as they were', () => {
      const session = open();
      // A suspension needs a recorded host process (002 §6.3).
      runtime.openSession({
        adapter: 'claude-code',
        hostSessionId: 'watcher',
        agentIdentity: 'watcher',
        hookStatePath: path.join(root, 'watcher.json'),
        workspacePath: root,
        hostProcess: { kind: 'identified', pid: 7, startTime: 'a' },
      });
      const expiresAt = new Date(START + 10 * MINUTE);
      expect(
        store.suspendSession(
          session.id,
          { pid: 7, startTime: 'a' },
          new Date(),
          expiresAt,
        ),
      ).toBe(true);
      const suspended = store.getSessionById(session.id);

      vi.setSystemTime(START + MINUTE);
      read(session.id);
      expect(store.getSessionById(session.id)).toEqual(suspended);

      const retired = store.closeSession(session.id, { expired: true });
      vi.setSystemTime(START + 2 * MINUTE);
      read(session.id);
      expect(store.getSessionById(session.id)).toEqual(retired);
    });
  },
);

describe('the activity write is best effort', () => {
  const busy = () =>
    new Database.SqliteError('database is locked', 'SQLITE_BUSY');

  it('lists at once while another connection holds the write lock', () => {
    const filename = path.join(root, 'locked.db');
    const db = createDb(filename);
    store = new RuntimeStore(db);
    runtime = new AgentMonitorRuntime(store, new SourceRegistry());
    const session = open();
    runtime.postMessage({ sessionId: session.id, body: 'pending' });
    const unread = store.listEvents({ sessionId: session.id });
    expect(unread).toHaveLength(1);
    vi.setSystemTime(START + 2 * MINUTE);
    const before = store.getSessionById(session.id);

    const writer = new Database(filename);
    try {
      writer.exec('BEGIN IMMEDIATE');
      const started = performance.now();
      expect(runtime.listEvents({ sessionId: session.id })).toEqual(unread);
      // Far below the 5 s busy timeout the connection otherwise waits.
      expect(performance.now() - started).toBeLessThan(2_500);
      expect(store.getSessionById(session.id)).toEqual(before);
      expect(db.$client.pragma('busy_timeout', { simple: true })).toBe(5_000);
      writer.exec('ROLLBACK');
    } finally {
      writer.close();
      db.$client.close();
    }
  });

  it('reports an applied acknowledgement when its activity write fails', () => {
    const session = open();
    runtime.postMessage({ sessionId: session.id, body: 'pending' });
    vi.setSystemTime(START + 2 * MINUTE);
    const touch = vi
      .spyOn(store, 'touchSessionOnRead')
      .mockImplementation(() => {
        throw busy();
      });

    expect(runtime.acknowledgeSession(session.id)).toBe(1);

    expect(touch).toHaveBeenCalledOnce();
    expect(
      store.listEvents({ sessionId: session.id, unreadOnly: true }),
    ).toEqual([]);
  });

  it('does not swallow a programming error', () => {
    const session = open();
    vi.setSystemTime(START + 2 * MINUTE);
    vi.spyOn(store, 'touchSessionOnRead').mockImplementation(() => {
      throw new TypeError('faulty write');
    });

    expect(() => runtime.listEvents({ sessionId: session.id })).toThrow(
      'faulty write',
    );
  });

  it('writes nothing for a poll inside the interval', () => {
    const session = open();
    const touch = vi.spyOn(store, 'touchSessionOnRead');

    vi.setSystemTime(START + MINUTE - 1_000);
    runtime.listEvents({ sessionId: session.id });
    expect(touch).not.toHaveBeenCalled();

    vi.setSystemTime(START + MINUTE);
    runtime.listEvents({ sessionId: session.id });
    expect(touch).toHaveBeenCalledOnce();
  });
});
