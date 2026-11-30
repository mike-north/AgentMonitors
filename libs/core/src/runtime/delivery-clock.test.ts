/** Delivery decisions can use a controlled clock while leases retain wall-clock expiry. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { createDb } from '../inbox/db.js';
import { SourceRegistry } from '../observation/registry.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

it('uses one decision clock for previews, diagnosis, and reservation without shifting the lease', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'delivery-clock-'));
  const db = createDb(':memory:');
  try {
    const store = new RuntimeStore(db);
    let now = new Date('2026-01-01T00:00:14.999Z');
    const runtime = new AgentMonitorRuntime(
      store,
      new SourceRegistry(),
      [claudeCodeAdapter],
      undefined,
      {
        deliveryDecisionNow: () => now,
      },
    );
    const session = runtime.openSession(
      claudeCodeAdapter.createSessionInput({
        hostSessionId: 'lead',
        workspacePath: workspace,
      }),
    ).id;
    const event = {
      workspacePath: workspace,
      monitorId: 'high',
      sourceName: 'manual',
      urgency: 'high' as const,
      title: 'high',
      body: 'Inspect',
      summary: 'high',
      payload: {},
      snapshotMetadata: {},
      snapshotText: null,
      diffText: null,
      objectKey: 'high',
      baselineStrategy: 'incremental' as const,
      queryScope: {},
      tags: [],
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    store.insertEvent(event);
    store.insertEvent({
      ...event,
      monitorId: 'normal',
      objectKey: 'normal',
      urgency: 'normal',
      title: 'normal',
    });
    // 002 §9.1: before 15 seconds neither preview nor reservation may surface high work.
    const projectedBefore = Date.now();
    const beforeBoundary = runtime.refreshHookState(session);
    expect(beforeBoundary.hasPendingHigh).toBe(false);
    expect(Date.parse(beforeBoundary.updatedAt)).toBeGreaterThanOrEqual(
      projectedBefore,
    );
    expect(runtime.previewSettledHighDelivery(session)).toEqual([]);
    expect(runtime.previewCoalescedReminder(session)).toBeUndefined();
    expect(runtime.claimDelivery(session, 'turn-interruptible')).toBeNull();
    expect(runtime.reserveDelivery(session, 'turn-interruptible')).toBeNull();
    expect(
      runtime.diagnoseHookDelivery(session, 'turn-interruptible').holds,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'settle-window' }),
      ]),
    );
    now = new Date('2026-01-01T00:00:15.000Z');
    expect(runtime.refreshHookState(session).hasPendingHigh).toBe(true);
    expect(runtime.previewSettledHighDelivery(session)).toHaveLength(1);
    expect(runtime.previewCoalescedReminder(session)).toBe(
      'Monitored changes are pending.',
    );
    const before = Date.now();
    const reservation = runtime.reserveDelivery(session, 'turn-interruptible');
    expect(reservation?.claim.events).toHaveLength(1);
    expect(reservation?.expiresAt).toBeGreaterThan(before);
    if (!reservation)
      throw new Error('Expected a reservation at the settle boundary');
    expect(runtime.commitDelivery(reservation.reservationId)).not.toBeNull();
    store.insertEvent({
      ...event,
      monitorId: 'second',
      objectKey: 'second',
      title: 'second',
    });
    expect(
      runtime.claimDelivery(session, 'turn-interruptible')?.events,
    ).toEqual([expect.objectContaining({ title: 'second' })]);
    // The decision clock can also be ahead of wall time; the projection still agrees.
    const future = new Date('2100-01-01T00:00:00.000Z');
    store.insertEvent({
      ...event,
      monitorId: 'future',
      objectKey: 'future',
      title: 'future',
      createdAt: future,
    });
    now = new Date(future.getTime() + 14_999);
    expect(runtime.refreshHookState(session).hasPendingHigh).toBe(false);
    expect(runtime.previewSettledHighDelivery(session)).toEqual([]);
    expect(runtime.claimDelivery(session, 'turn-interruptible')).toBeNull();
    now = new Date(future.getTime() + 15_000);
    expect(runtime.refreshHookState(session).hasPendingHigh).toBe(true);
    expect(runtime.previewSettledHighDelivery(session)).toHaveLength(1);
    expect(
      runtime.claimDelivery(session, 'turn-interruptible')?.events,
    ).toEqual([expect.objectContaining({ title: 'future' })]);
  } finally {
    (db as unknown as { $client: { close(): void } }).$client.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
