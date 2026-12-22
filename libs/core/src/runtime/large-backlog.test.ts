/** A backlog past SQLite's bound-variable limit stays deliverable (002 §9). */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { SourceRegistry } from '../observation/registry.js';
import { createDb } from '../storage/db.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

/** SQLite's default limit is 32,766 bound variables per statement. */
const BACKLOG = 33_000;

const workspaces: string[] = [];
afterAll(() => {
  for (const workspace of workspaces) {
    rmSync(workspace, { recursive: true, force: true });
  }
});

function backlog() {
  const workspace = mkdtempSync(path.join(tmpdir(), 'large-backlog-'));
  workspaces.push(workspace);
  const db = createDb(path.join(workspace, 'runtime.db'));
  const store = new RuntimeStore(db);
  const runtime = new AgentMonitorRuntime(store, new SourceRegistry(), [
    claudeCodeAdapter,
  ]);
  const session = runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: 'host',
      workspacePath: workspace,
    }),
  ).id;
  const client = (
    db as unknown as {
      $client: { transaction: (run: () => void) => () => void };
    }
  ).$client;
  const ids: string[] = [];
  client.transaction(() => {
    for (let index = 0; index < BACKLOG; index++) {
      ids.push(
        store.insertEvent({
          workspacePath: workspace,
          monitorId: 'm',
          sourceName: 'file-fingerprint',
          urgency: 'normal',
          title: `t${String(index)}`,
          body: '',
          summary: 's',
          payload: {},
          snapshotMetadata: {},
          // No artifact: cursor bookkeeping is per object and only adds time.
          snapshotText: null,
          diffText: null,
          objectKey: `o${String(index)}`,
          baselineStrategy: 'net',
          queryScope: {},
          tags: [],
          createdAt: new Date(),
        }).id,
      );
    }
  })();
  return { workspace, store, runtime, session, ids };
}

describe('a backlog past the SQLite variable limit', () => {
  it('delivers, recaps, acknowledges and retracts', () => {
    const { workspace, runtime, session, ids } = backlog();

    const reminder = runtime.reserveDelivery(session, 'turn-interruptible');
    expect(reminder).not.toBeNull();
    runtime.commitDelivery(reminder?.reservationId ?? '');

    runtime.postMessage({ sessionId: session, body: 'urgent post' });
    expect(runtime.claimDelivery(session, 'turn-interruptible')).not.toBeNull();
    expect(runtime.claimDelivery(session, 'post-compact')).not.toBeNull();

    // Claimed rows stay unread until acknowledged.
    const unread = runtime
      .listEvents({ sessionId: session, unreadOnly: true })
      .map((event) => event.id);
    expect(unread).toHaveLength(BACKLOG + 1);

    expect(runtime.acknowledgeSession(session)).toBe(BACKLOG + 1);
    expect(
      runtime.listEvents({ sessionId: session, unreadOnly: true }),
    ).toEqual([]);

    expect(
      runtime.retractObjectEvents({
        workspacePath: workspace,
        monitorId: 'm',
        objectKey: 'o0',
        eventIds: ids,
      }),
    ).toBe(BACKLOG);
  }, 300_000);
});
