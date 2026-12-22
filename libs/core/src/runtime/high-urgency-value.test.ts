/**
 * A `high` delivery from `command-poll` / `api-poll` says what changed even when
 * there is no diff yet (issue #856).
 *
 * @see ../../../../docs/specs/002-runtime-delivery.md §9.1
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { SourceRegistry } from '../observation/registry.js';
import { createDb } from '../storage/db.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Claim one settled event and return its delivery summary. */
function deliver(input: {
  sourceName: string;
  urgency: 'high' | 'normal';
  diffText: string | null;
}) {
  const root = mkdtempSync(path.join(tmpdir(), 'agentmon-value-'));
  tempDirs.push(root);
  const store = new RuntimeStore(createDb(path.join(root, 'agentmon.db')));
  const session = store.openSession({
    adapter: 'claude-code',
    hostSessionId: 'h',
    agentIdentity: 'h',
    role: 'lead',
    workspacePath: root,
    hookStatePath: path.join(root, 'h.json'),
  });
  store.insertEvent({
    workspacePath: root,
    monitorId: 'watcher',
    ...input,
    title: 'changed',
    body: 'Look.',
    summary: 'changed',
    payload: {},
    snapshotMetadata: {},
    snapshotText: 'new value',
    objectKey: 'obj',
    queryScope: {},
    tags: [],
    createdAt: new Date(Date.now() - 60_000),
  });
  const runtime = new AgentMonitorRuntime(store, new SourceRegistry(), [
    claudeCodeAdapter,
  ]);
  const claim = runtime.claimDelivery(session.id, 'post-compact');
  return claim?.events[0];
}

describe('new value in place of a missing diff', () => {
  it.each(['command-poll', 'api-poll'])('is carried for %s', (sourceName) => {
    expect(
      deliver({ sourceName, urgency: 'high', diffText: null }),
    ).toMatchObject({ currentValue: 'new value' });
  });

  it.each([
    { sourceName: 'command-poll', urgency: 'high', diffText: '+ 1: x' },
    { sourceName: 'command-poll', urgency: 'normal', diffText: null },
    { sourceName: 'file-fingerprint', urgency: 'high', diffText: null },
  ] as const)('is omitted for %o', (input) => {
    expect(deliver(input)).not.toHaveProperty('currentValue');
  });
});
