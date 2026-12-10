/**
 * `monitor explain` delivery counts for a `net` monitor: rows the per-recipient
 * net collapse suppressed are reported under their own count and are never
 * folded into `claimed` or `acknowledged` (a claimed row was surfaced to the
 * session; a net-suppressed row deliberately was not). The collapse only
 * suppresses rows that no earlier claim had already surfaced, so a later
 * recap never relabels shown rows as suppressed.
 *
 * Every expected counts object below is derived from what the scenario showed
 * the session, and is asserted exactly (`toEqual`), so an extra or missing
 * count key fails.
 *
 * A recap re-shows claimed-but-unacknowledged endpoints. It must render each
 * one with the delta that endpoint was first claimed with (this recipient's
 * cursor → endpoint), not a recomputation against a cursor that the earlier
 * claim already moved to the endpoint.
 *
 * Deltas are line-based (`buildTextDiff`, 002 §5.2): a single-line snapshot
 * changing from `a` to `b` renders as `- 1: a` / `+ 1: b`.
 *
 * @see docs/specs/002-runtime-delivery.md §1.1.7 (net collapse over unclaimed events)
 * @see docs/specs/002-runtime-delivery.md §5.2 (snapshots and diffs)
 * @see docs/specs/002-runtime-delivery.md §9 (claimed set equals rendered set)
 * @see docs/specs/005-cli-reference.md `monitor explain` delivery counts
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import type { ObservationSource } from '../observation/types.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

const connections: Database.Database[] = [];
afterEach(() => {
  for (const client of connections.splice(0)) {
    if (client.open) client.close();
  }
  vi.useRealTimers();
});

/**
 * One lead session plus a single high-urgency monitor over one shared object,
 * with the given `baseline-strategy`. `emit(version)` produces exactly one
 * settled event for that object.
 */
function setup(baselineStrategy: 'net' | 'incremental') {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'));
  const workspace = mkdtempSync(path.join(tmpdir(), 'explain-net-'));
  const monitorsDir = path.join(workspace, 'monitors');
  let snapshot: string | undefined;
  const source: ObservationSource = {
    name: 'versioned-object',
    stateful: true,
    scopeSchema: {
      type: 'object',
      properties: {},
      additionalProperties: true,
    },
    observe: () =>
      Promise.resolve({
        observations:
          snapshot === undefined
            ? []
            : [
                {
                  objectKey: 'shared-object',
                  snapshotText: snapshot,
                  title: snapshot,
                  summary: snapshot,
                },
              ],
        nextState: {},
      }),
  };
  const registry = new SourceRegistry();
  registry.register(source);
  const db = createDb(path.join(workspace, 'runtime.db'));
  connections.push((db as unknown as { $client: Database.Database }).$client);
  const store = new RuntimeStore(db);
  const runtime = new AgentMonitorRuntime(store, registry, [claudeCodeAdapter]);
  const session = runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: 'explain-net',
      workspacePath: workspace,
    }),
  );
  mkdirSync(path.join(monitorsDir, 'net-mon'), { recursive: true });
  writeFileSync(
    path.join(monitorsDir, 'net-mon', 'MONITOR.md'),
    `---
name: net-mon
watch:
  type: versioned-object
  interval: 1s
urgency: high
notify:
  strategy: debounce
  settle-for: 1s
baseline-strategy: ${baselineStrategy}
---
Handle net-mon changes.
`,
  );
  const emit = async (version: string) => {
    vi.advanceTimersByTime(60_000);
    snapshot = version;
    await runtime.tick(monitorsDir, workspace);
    snapshot = undefined;
    vi.advanceTimersByTime(60_000);
    await runtime.tick(monitorsDir, workspace);
  };
  /**
   * Like `emit`, but on a short clock: the event settles about 2.25 s after
   * its observation, so it can still sit inside the high-urgency claim settle
   * window (`highUrgencyClaimSettleMs`, 15 s) when the next claim runs.
   */
  const emitQuickly = async (version: string) => {
    vi.advanceTimersByTime(1_000);
    snapshot = version;
    await runtime.tick(monitorsDir, workspace);
    snapshot = undefined;
    vi.advanceTimersByTime(1_250);
    await runtime.tick(monitorsDir, workspace);
  };
  const deliveryCounts = async () => {
    const report = await runtime.explainMonitor({
      monitorId: 'net-mon',
      monitorsDir,
      workspacePath: workspace,
    });
    return report.stages.find((stage) => stage.id === 'delivery')?.details;
  };
  const allEventIds = () =>
    store
      .listDeliveryProjectionsForMonitor('net-mon', workspace)
      .map((projection) => projection.eventId);
  const shownSummaries = (
    lifecycle: Parameters<typeof runtime.claimDelivery>[1],
  ) =>
    runtime.claimDelivery(session.id, lifecycle)?.events.map((e) => e.summary);
  /** What a claim rendered: each event's summary and per-recipient delta. */
  const shownWithDiffs = (
    lifecycle: Parameters<typeof runtime.claimDelivery>[1],
  ) =>
    runtime
      .claimDelivery(session.id, lifecycle)
      ?.events.map((e) => ({ summary: e.summary, diffText: e.diffText }));
  return {
    runtime,
    store,
    workspace,
    monitorsDir,
    session,
    emit,
    emitQuickly,
    deliveryCounts,
    allEventIds,
    shownSummaries,
    shownWithDiffs,
  };
}

describe('monitor explain delivery counts (net-suppressed rows)', () => {
  it('reports the same suppressed classification in doctor', async () => {
    const h = setup('net');
    await h.emit('v1');
    await h.emit('v2');
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v2']);
    const report = await h.runtime.doctorReport({
      monitorsDir: h.monitorsDir,
      workspacePath: h.workspace,
    });
    expect(report.monitors[0]?.delivery).toEqual({
      unread: 0,
      claimed: 1,
      acknowledged: 0,
      netSuppressed: 1,
    });
  });

  it('excludes retained projections from both counts after a lead reopens as a subagent', async () => {
    const h = setup('net');
    await h.emit('v1');
    await h.emit('v2');
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v2']);
    expect(await h.deliveryCounts()).toMatchObject({
      claimed: 1,
      netSuppressed: 1,
    });

    const reopened = h.runtime.openSession({
      ...claudeCodeAdapter.createSessionInput({
        hostSessionId: h.session.hostSessionId,
        workspacePath: h.workspace,
      }),
      role: 'subagent',
    });
    expect(reopened.id).toBe(h.session.id);
    expect(h.allEventIds()).toHaveLength(2);

    const doctor = await h.runtime.doctorReport({
      monitorsDir: h.monitorsDir,
      workspacePath: h.workspace,
    });
    expect(doctor.monitors[0]?.delivery).toEqual({
      unread: 0,
      claimed: 0,
      acknowledged: 0,
      netSuppressed: 0,
    });
    const explained = await h.deliveryCounts();
    expect(explained).not.toHaveProperty('claimed');
    expect(explained).not.toHaveProperty('netSuppressed');
  });

  it('rolls back a failed recap claim including suppression and recap cursor', async () => {
    const h = setup('net');
    await h.emit('v1');
    await h.emit('v2');
    const before = h.store.getSessionById(h.session.id).lastRecapAt;
    vi.spyOn(h.store, 'markClaimed').mockImplementation(() => {
      throw new Error('claim failed');
    });
    expect(() => h.shownSummaries('post-compact')).toThrow('claim failed');
    const projections = h.store.listDeliveryProjectionsForMonitor(
      'net-mon',
      h.workspace,
    );
    expect(
      projections.map((p) => [p.deliveryState, p.netSuppressed ?? false]),
    ).toEqual([
      ['unread', false],
      ['unread', false],
    ]);
    expect(h.store.getSessionById(h.session.id).lastRecapAt).toEqual(before);
  });

  it('rolls back claims, object cursors, and the recap cursor when the recap update fails', async () => {
    const h = setup('net');
    await h.emit('v1');
    await h.emit('v2');
    const before = h.store.getSessionById(h.session.id).lastRecapAt;
    const objectCursor = () =>
      h.store.getSessionObjectCursor(
        h.session.id,
        'net-mon',
        'shared-object',
        h.workspace,
      );
    const objectCursorBefore = objectCursor();
    const update = h.store.updateSessionRecap.bind(h.store);
    vi.spyOn(h.store, 'updateSessionRecap').mockImplementation((id) => {
      expect(objectCursor()?.baselineContent).toBe('v2');
      update(id);
      throw new Error('recap failed');
    });
    expect(() => h.shownSummaries('post-compact')).toThrow('recap failed');
    expect(objectCursor()).toEqual(objectCursorBefore);
    const projections = h.store.listDeliveryProjectionsForMonitor(
      'net-mon',
      h.workspace,
    );
    expect(
      projections.map((p) => [p.deliveryState, p.netSuppressed ?? false]),
    ).toEqual([
      ['unread', false],
      ['unread', false],
    ]);
    expect(h.store.getSessionById(h.session.id).lastRecapAt).toEqual(before);
  });

  it('preserves the next offer for a truncated post when the recap update fails', () => {
    const h = setup('net');
    const resurfaceAfterMs = 1_000;
    const { eventId } = h.runtime.postMessage({
      sessionId: h.session.id,
      body: 'P'.repeat(8_000),
      requireAck: true,
      resurfaceAfterMs,
      maxResurfaces: 1,
    });
    const recap = h.runtime.reserveDelivery(h.session.id, 'post-compact');
    if (!recap) throw new Error('Expected a recap reservation');
    expect(recap.claim.events.map((event) => event.eventId)).toEqual([eventId]);
    const pendingOffers = () =>
      h.store.pendingEventsForSession(h.session.id).map((event) => event.id);

    expect(
      h.runtime.preparePostDelivery(recap.reservationId, [eventId], eventId),
    ).toBe(true);
    expect(pendingOffers()).toEqual([]);
    const recapWrite = vi
      .spyOn(h.store, 'updateSessionRecap')
      .mockImplementation(() => {
        throw new Error('recap failed');
      });
    expect(() =>
      h.runtime.commitDelivery(recap.reservationId, [eventId]),
    ).toThrow('recap failed');

    vi.advanceTimersByTime(resurfaceAfterMs - 1);
    expect(pendingOffers()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(pendingOffers()).toEqual([eventId]);

    recapWrite.mockRestore();
    const retry = h.runtime.reserveDelivery(h.session.id, 'post-compact');
    if (!retry) throw new Error('Expected another recap reservation');
    expect(
      h.runtime.preparePostDelivery(retry.reservationId, [eventId], eventId),
    ).toBe(true);
    expect(
      h.runtime.commitDelivery(retry.reservationId, [eventId]),
    ).not.toBeNull();
    vi.advanceTimersByTime(resurfaceAfterMs);
    expect(pendingOffers()).toEqual([]);
  });
  it('counts net-suppressed rows separately from claimed and unread (#572)', async () => {
    const h = setup('net');
    // v1, v2, v3 accumulate unread; one claim surfaces only the newest (v3)
    // and net-suppresses the older intermediates v1, v2.
    await h.emit('v1');
    await h.emit('v2');
    await h.emit('v3');
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v3']);
    // v4 arrives after the claim and stays unread.
    await h.emit('v4');

    // Shown: v3 (claimed). Never shown: v1, v2 (suppressed), v4 (unread).
    expect(await h.deliveryCounts()).toEqual({
      claimed: 1,
      netSuppressed: 2,
      unread: 1,
    });
  });

  it('keeps net-suppressed rows out of acknowledged after an ack by event ID (#572)', async () => {
    const h = setup('net');
    await h.emit('v1');
    await h.emit('v2');
    await h.emit('v3');
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v3']);

    // Ack-all acknowledges only what the session was shown (v3).
    h.runtime.acknowledgeSession(h.session.id);
    expect(await h.deliveryCounts()).toEqual({
      acknowledged: 1,
      netSuppressed: 2,
    });

    // A scoped ack naming every row (as `events ack --event-ids` can) must not
    // turn the never-shown v1, v2 into acknowledged rows.
    h.runtime.acknowledgeSession(h.session.id, h.allEventIds());
    expect(await h.deliveryCounts()).toEqual({
      acknowledged: 1,
      netSuppressed: 2,
    });
  });

  it('does not relabel rows an earlier claim showed when a recap collapses over them (#572)', async () => {
    const h = setup('net');
    await h.emit('v1');
    await h.emit('v2');
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v2']);
    await h.emit('v3');
    await h.emit('v4');
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v4']);
    // Shown: v2, v4. Suppressed: v1, v3.
    expect(await h.deliveryCounts()).toEqual({
      claimed: 2,
      netSuppressed: 2,
    });

    await h.emit('v5');
    // The recap renders only the newest version of the object.
    expect(h.shownSummaries('post-compact')).toEqual(['v5']);
    // Shown: v2, v4 (earlier claims) and v5 (the recap) — all claimed.
    // Only v1, v3 were never shown.
    expect(await h.deliveryCounts()).toEqual({
      claimed: 3,
      netSuppressed: 2,
    });

    // The rows the session was shown stay unread until acknowledged, so
    // ack-all acknowledges all three of them.
    h.runtime.acknowledgeSession(h.session.id);
    expect(await h.deliveryCounts()).toEqual({
      acknowledged: 3,
      netSuppressed: 2,
    });
  });

  it('reports no netSuppressed count for an incremental monitor (#572)', async () => {
    const h = setup('incremental');
    await h.emit('v1');
    await h.emit('v2');
    await h.emit('v3');
    // `incremental` delivers every version in order.
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v1', 'v2', 'v3']);
    await h.emit('v4');

    expect(await h.deliveryCounts()).toEqual({
      claimed: 3,
      unread: 1,
    });
  });
});

describe('net collapse across successive recaps', () => {
  it('keeps the endpoint delta when a later recap re-shows a claimed endpoint (#572)', async () => {
    const h = setup('net');
    await h.emit('v1');
    await h.emit('v2');
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v2']);
    await h.emit('v3');
    await h.emit('v4');
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v4']);
    await h.emit('v5');

    // The cursor sits at v4 (the last artifact shown), so v5's delta is
    // v4 → v5. Every recap until acknowledgement re-shows that same delta.
    const v4ToV5 = { summary: 'v5', diffText: '- 1: v4\n+ 1: v5' };
    expect(h.shownWithDiffs('post-compact')).toEqual([v4ToV5]);
    expect(h.shownWithDiffs('post-compact')).toEqual([v4ToV5]);
    expect(h.shownWithDiffs('post-compact')).toEqual([v4ToV5]);
  });

  it('keeps a claimed endpoint delta in a recap with no newer event (#572)', async () => {
    const h = setup('net');
    await h.emit('v1');
    await h.emit('v2');
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v2']);
    await h.emit('v3');
    await h.emit('v4');
    // The cursor sat at v2 when v4 was claimed, so v4's delta is v2 → v4.
    const v2ToV4 = { summary: 'v4', diffText: '- 1: v2\n+ 1: v4' };
    expect(h.shownWithDiffs('turn-interruptible')).toEqual([v2ToV4]);

    expect(h.shownWithDiffs('post-compact')).toEqual([v2ToV4]);
    expect(h.shownWithDiffs('post-compact')).toEqual([v2ToV4]);
  });

  it('re-anchors an unclaimed endpoint to a cursor that moved after it was projected (#572)', async () => {
    const h = setup('net');
    await h.emit('v0');
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v0']);
    // v1 settles; 20 s later v2 and v3 arrive about 2.25 s apart. Both are
    // projected while the cursor still sits at v0.
    await h.emitQuickly('v1');
    vi.advanceTimersByTime(20_000);
    await h.emitQuickly('v2');
    await h.emitQuickly('v3');
    // Only v1 is past the high-urgency claim settle window, so this claim
    // takes v1 alone and moves the cursor to v1 while v2 and v3 stay unread.
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v1']);

    vi.advanceTimersByTime(20_000);
    // The v2 + v3 group collapses to its endpoint, v3.
    expect(h.shownSummaries('turn-interruptible')).toEqual(['v3']);

    // The cursor sat at v1 when v3 was claimed, so v3's delta is v1 → v3,
    // not the v0 → v3 delta it was projected with. Every recap shows it.
    const v1ToV3 = { summary: 'v3', diffText: '- 1: v1\n+ 1: v3' };
    expect(h.shownWithDiffs('post-compact')).toEqual([v1ToV3]);
    expect(h.shownWithDiffs('post-compact')).toEqual([v1ToV3]);
  });
});
