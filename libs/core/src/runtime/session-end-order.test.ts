/** The daemon orders explicit registration against explicit end (002 §6.1). */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb } from '../storage/db.js';
import { restoreVersionSevenDatabase } from '../storage/fixtures/unversioned-database.js';
import { SourceRegistry } from '../observation/registry.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

function createRuntime(file: string): AgentMonitorRuntime {
  return new AgentMonitorRuntime(
    new RuntimeStore(createDb(file)),
    new SourceRegistry(),
  );
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function dbPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'session-end-order-'));
  dirs.push(dir);
  return path.join(dir, 'state.db');
}

const input = {
  adapter: 'claude-code',
  hostSessionId: 'host-1',
  agentIdentity: 'claude-code:host-1',
  hookStatePath: '/tmp/hook-state.json',
  workspacePath: '/work',
};

describe('session registration and end are judged by the daemon', () => {
  it('keeps an explicit end against an open without lifecycle fields', () => {
    const runtime = createRuntime(':memory:');
    const session = runtime.openSession({
      ...input,
      registeredAt: new Date(1_000),
    });
    runtime.closeSession(session.id, new Date(), new Date(2_000));

    // A delivery-side attach or an older client sends no registration time.
    const attached = runtime.openSession(input);
    expect(attached.status).toBe('dormant');
    expect(attached.endedAt).toEqual(new Date(2_000));
  });

  it('keeps an explicit end against a registration from before it', () => {
    const runtime = createRuntime(':memory:');
    const session = runtime.openSession({
      ...input,
      registeredAt: new Date(1_000),
    });
    runtime.closeSession(session.id, new Date(), new Date(2_000));

    for (const at of [1_500, 2_000]) {
      const late = runtime.openSession({
        ...input,
        registeredAt: new Date(at),
      });
      expect(late.status).toBe('dormant');
      expect(late.endedAt).toEqual(new Date(2_000));
    }
  });

  it('reopens an ended session only for a later registration', () => {
    const runtime = createRuntime(':memory:');
    const session = runtime.openSession({
      ...input,
      registeredAt: new Date(1_000),
    });
    runtime.closeSession(session.id, new Date(), new Date(2_000));

    const resumed = runtime.openSession({
      ...input,
      registeredAt: new Date(3_000),
    });
    expect(resumed.id).toBe(session.id);
    expect(resumed.status).toBe('active');
    expect(resumed.endedAt).toBeUndefined();
  });

  it('ignores an end that is older than the latest registration', () => {
    const runtime = createRuntime(':memory:');
    const session = runtime.openSession({
      ...input,
      registeredAt: new Date(3_000),
    });
    // A SessionEnd from the previous run reaches the daemon after the resume.
    const stale = runtime.closeSession(session.id, new Date(), new Date(2_000));
    expect(stale.status).toBe('active');
    expect(stale.endedAt).toBeUndefined();
  });

  it('lets activity resume a dormant session but never an ended one', () => {
    const store = new RuntimeStore(createDb(':memory:'));
    const quiet = store.openSession(input);
    store.closeSession(quiet.id);
    store.touchSession(quiet.id);
    expect(store.getSessionById(quiet.id).status).toBe('active');

    const ended = store.openSession({ ...input, hostSessionId: 'host-2' });
    store.endSession(ended.id, new Date(5_000));
    store.touchSession(ended.id);
    expect(store.getSessionById(ended.id).status).toBe('dormant');
  });

  it('keeps the end across a reopen of the database', () => {
    const file = dbPath();
    const first = createRuntime(file);
    const session = first.openSession({
      ...input,
      registeredAt: new Date(1_000),
    });
    first.closeSession(session.id, new Date(), new Date(2_000));

    const second = createRuntime(file);
    expect(second.openSession(input).status).toBe('dormant');
  });

  it('orders an end and a registration from two connections', () => {
    const file = dbPath();
    const opener = new RuntimeStore(createDb(file));
    const ender = new RuntimeStore(createDb(file));
    const session = opener.openSession({
      ...input,
      registeredAt: new Date(1_000),
    });
    expect(ender.endSession(session.id, new Date(2_000)).ended).toBe(true);
    expect(opener.openSession(input).status).toBe('dormant');
    expect(
      opener.openSession({ ...input, registeredAt: new Date(2_500) }).status,
    ).toBe('active');
    expect(ender.endSession(session.id, new Date(2_400)).ended).toBe(false);
  });

  it('keeps a session that ended before the upgrade ended', () => {
    const file = dbPath();
    // A database written by the release before registration and end markers:
    // an explicit end was just a dormant row.
    const first = createRuntime(file);
    const session = first.openSession(input);
    first.closeSession(session.id, new Date(5_000));
    const raw = new Database(file);
    restoreVersionSevenDatabase(raw);
    raw.exec(`
      UPDATE agent_sessions SET dormant_at = 5;
      ALTER TABLE agent_sessions DROP COLUMN registered_at;
      ALTER TABLE agent_sessions DROP COLUMN closed_at;
      ALTER TABLE agent_sessions DROP COLUMN host_process_kind;
      ALTER TABLE agent_sessions DROP COLUMN host_process_pid;
      ALTER TABLE agent_sessions DROP COLUMN host_process_start_time;
      ALTER TABLE agent_sessions DROP COLUMN host_process_detail;
      ALTER TABLE agent_sessions DROP COLUMN host_process_observed_at;
      DELETE FROM agentmonitors_migrations WHERE version >= 5;
    `);
    raw.close();

    const store = new RuntimeStore(createDb(file));
    // A late hook delivery or watch declaration is activity, not a resume.
    store.touchSession(session.id);
    expect(store.getSessionById(session.id).status).toBe('dormant');
    expect(store.getSessionById(session.id).endedAt).toEqual(new Date(5_000));
    // A registration that predates the end leaves it in force.
    expect(
      store.openSession({ ...input, registeredAt: new Date(4_000) }).status,
    ).toBe('dormant');
    // A genuine resume registers after the end and still reopens it.
    const resumed = store.openSession({
      ...input,
      registeredAt: new Date(6_000),
    });
    expect(resumed.status).toBe('active');
  });
});
