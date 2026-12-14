/** Durable endpoint bindings and wake permissions survive database reopen. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { createDb } from '../storage/db.js';
import { restoreUnversionedDatabase } from '../storage/fixtures/unversioned-database.js';
import { RuntimeStore } from './store.js';

it.each([
  { label: 'invalidation', binding: null },
  {
    label: 'replacement',
    binding: { controlSocketPath: '/new', threadId: 'new' },
  },
])('does not undo a concurrent $label during refresh', ({ binding }) => {
  const root = mkdtempSync(path.join(tmpdir(), 'binding-race-'));
  const file = path.join(root, 'state.db');
  const firstDb = createDb(file);
  const secondDb = createDb(file);
  const first = new RuntimeStore(firstDb);
  const second = new RuntimeStore(secondDb);
  const input = {
    adapter: 'test',
    hostSessionId: 's',
    agentIdentity: 's',
    hookStatePath: '/state',
    workspacePath: '/workspace',
  };
  const session = first.openSession({
    ...input,
    transportBinding: { controlSocketPath: '/old', threadId: 'old' },
  });
  const NativeDate = Date;
  let interleaved = false;
  // The refresh reads the row before taking its timestamp. Commit the other
  // connection's write at that boundary, then let the refresh continue.
  vi.stubGlobal(
    'Date',
    new Proxy(NativeDate, {
      construct(target, args, newTarget) {
        if (!interleaved) {
          interleaved = true;
          second.openSession({ ...input, transportBinding: binding });
        }
        return Reflect.construct(target, args, newTarget);
      },
    }),
  );
  try {
    first.openSession(input);
    expect(interleaved).toBe(true);
    expect(first.getSessionById(session.id).transportBinding).toEqual(
      binding ?? undefined,
    );
  } finally {
    vi.unstubAllGlobals();
    (firstDb as unknown as { $client: Database }).$client.close();
    (secondDb as unknown as { $client: Database }).$client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('preserves a close committed after the attaching connection read the session', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'attach-close-'));
  const file = path.join(root, 'state.db');
  const attachingDb = createDb(file);
  const endingDb = createDb(file);
  const attaching = new RuntimeStore(attachingDb);
  const ending = new RuntimeStore(endingDb);
  const input = {
    adapter: 'test',
    hostSessionId: 's',
    agentIdentity: 's',
    hookStatePath: '/state',
    workspacePath: '/workspace',
  };
  const session = attaching.openSession(input);
  const NativeDate = Date;
  let interleaved = false;
  vi.stubGlobal(
    'Date',
    new Proxy(NativeDate, {
      construct(target, args, newTarget) {
        if (!interleaved) {
          interleaved = true;
          ending.closeSession(session.id);
        }
        return Reflect.construct(target, args, newTarget);
      },
    }),
  );
  try {
    expect(() =>
      attaching.openSession({ ...input, reopenClosed: false }),
    ).toThrow('explicitly ended');
    expect(interleaved).toBe(true);
    expect(attaching.getSessionById(session.id).status).toBe('dormant');
  } finally {
    vi.unstubAllGlobals();
    (attachingDb as unknown as { $client: Database }).$client.close();
    (endingDb as unknown as { $client: Database }).$client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('retains a session endpoint and event permission across reopening', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'binding-'));
  const file = path.join(root, 'state.db');
  const db = createDb(file);
  const store = new RuntimeStore(db);
  const session = store.openSession({
    adapter: 'test',
    hostSessionId: 's',
    agentIdentity: 's',
    hookStatePath: '/state',
    transportBinding: { controlSocketPath: '/socket', threadId: 'thread' },
    workspacePath: '/workspace',
  });
  const event = store.insertEvent({
    workspacePath: null,
    monitorId: 'm',
    sourceName: 'test',
    urgency: 'normal',
    title: 't',
    body: '',
    summary: '',
    payload: {},
    snapshotMetadata: {},
    snapshotText: null,
    diffText: null,
    objectKey: null,
    baselineStrategy: null,
    wakeOnDelivery: true,
    queryScope: {},
    tags: [],
    createdAt: new Date(),
  });
  (db as unknown as { $client: Database }).$client.close();
  const reopened = createDb(file);
  const next = new RuntimeStore(reopened);
  expect(next.getSessionById(session.id)).toMatchObject({
    transportBinding: { controlSocketPath: '/socket', threadId: 'thread' },
  });
  const refresh = {
    adapter: 'test',
    hostSessionId: 's',
    agentIdentity: 's',
    hookStatePath: '/state',
    workspacePath: '/workspace',
  };
  expect(next.openSession(refresh).transportBinding).toEqual({
    controlSocketPath: '/socket',
    threadId: 'thread',
  });
  expect(() =>
    next.openSession({
      ...refresh,
      transportBinding: { controlSocketPath: '/socket' },
    } as never),
  ).toThrow();
  expect(() =>
    next.openSession({
      ...refresh,
      transportBinding: { threadId: 'thread' },
    } as never),
  ).toThrow();
  expect(next.getSessionById(session.id).transportBinding).toEqual({
    controlSocketPath: '/socket',
    threadId: 'thread',
  });
  expect(
    next.openSession({ ...refresh, workspacePath: '/other' }).transportBinding,
  ).toBeUndefined();
  expect(
    next.openSession({
      ...refresh,
      workspacePath: '/other',
      transportBinding: {
        controlSocketPath: '/other-socket',
        threadId: 'other',
      },
    }).transportBinding,
  ).toEqual({ controlSocketPath: '/other-socket', threadId: 'other' });
  expect(
    next.openSession({
      ...refresh,
      transportBinding: { controlSocketPath: '/new', threadId: 'new' },
    }).transportBinding,
  ).toEqual({ controlSocketPath: '/new', threadId: 'new' });
  expect(
    next.openSession({ ...refresh, transportBinding: null }).transportBinding,
  ).toBeUndefined();
  expect(next.getEventById(event.id).wakeOnDelivery).toBe(true);
  (reopened as unknown as { $client: Database }).$client.close();
  rmSync(root, { recursive: true, force: true });
});

it('migrates old rows without granting wake permission or inventing a binding', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'binding-legacy-'));
  const file = path.join(root, 'state.db');
  const db = createDb(file);
  const store = new RuntimeStore(db);
  const session = store.openSession({
    adapter: 'test',
    hostSessionId: 's',
    agentIdentity: 's',
    hookStatePath: '/state',
  });
  const event = store.insertEvent({
    workspacePath: null,
    monitorId: 'm',
    sourceName: 'test',
    urgency: 'normal',
    title: 't',
    body: '',
    summary: '',
    payload: {},
    snapshotMetadata: {},
    snapshotText: null,
    diffText: null,
    objectKey: null,
    baselineStrategy: null,
    queryScope: {},
    tags: [],
    createdAt: new Date(),
  });
  const client = (db as unknown as { $client: Database }).$client;
  restoreUnversionedDatabase(client);
  client.exec('ALTER TABLE agent_sessions DROP COLUMN control_socket_path');
  client.exec('ALTER TABLE agent_sessions DROP COLUMN thread_id');
  client.exec('ALTER TABLE monitor_events DROP COLUMN wake_on_delivery');
  client.close();
  const reopened = createDb(file);
  const next = new RuntimeStore(reopened);
  expect(next.getSessionById(session.id).transportBinding).toBeUndefined();
  expect(next.getEventById(event.id).wakeOnDelivery).toBe(false);
  (reopened as unknown as { $client: Database }).$client.close();
  rmSync(root, { recursive: true, force: true });
});
