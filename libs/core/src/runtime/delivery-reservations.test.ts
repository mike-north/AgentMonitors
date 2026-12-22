/**
 * Reserve → commit/release delivery semantics (006 §4, issue #300).
 *
 * These are the core state-machine tests for the fix that stops the channel
 * transport consuming a delivery before it has actually surfaced it. They assert
 * the contract directly against a real runtime + store (no socket): reserving
 * renders the claim and LEASES its rows without marking them claimed; committing
 * marks them claimed ("was surfaced", never acknowledged); releasing returns
 * them to the hook path; and a leased row is hidden from a concurrent claim so
 * the two transports do not double-surface it.
 *
 * @see docs/specs/006-agent-integration.md §4 (channel transport), §4.5 (cross-transport dedup)
 * @see docs/specs/002-runtime-delivery.md §7 (unread / claimed / acknowledged states)
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../storage/db.js';
import { SourceRegistry } from '../observation/registry.js';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { RuntimeStore } from './store.js';
import { AgentMonitorRuntime } from './service.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface Harness {
  runtime: AgentMonitorRuntime;
  store: RuntimeStore;
  sessionId: string;
  workspacePath: string;
  hookStatePath: string;
}

/**
 * A runtime with one lead session and one pending event projected into it — the
 * minimal state a `turn-interruptible` delivery surfaces. A `high` event is aged
 * 20s so it is past the 15s settle window (002 §9.1); a `normal` event surfaces
 * as the coalesced reminder. `reservationTtlMs` overrides the uncommitted-
 * reservation lifetime so expiry can be exercised deterministically.
 */
function makeHarness({
  urgency = 'high',
  reservationTtlMs,
  wakeOnDelivery,
  includeNormalVeto = false,
}: {
  urgency?: 'high' | 'normal' | 'low';
  reservationTtlMs?: number;
  wakeOnDelivery?: boolean;
  includeNormalVeto?: boolean;
} = {}): Harness {
  const workspacePath = mkdtempSync(path.join(tmpdir(), 'agentmon-reserve-'));
  tempDirs.push(workspacePath);
  const db = createDb(':memory:');
  const store = new RuntimeStore(db);
  const runtime = new AgentMonitorRuntime(
    store,
    new SourceRegistry(),
    [claudeCodeAdapter],
    undefined,
    reservationTtlMs === undefined
      ? {}
      : { deliveryReservationTtlMs: reservationTtlMs },
  );
  const session = runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: `reserve-${String(Math.random()).slice(2)}`,
      workspacePath,
    }),
  );
  const event = {
    workspacePath,
    monitorId: 'urgent-monitor',
    sourceName: 'manual',
    urgency,
    title: 'CI failed',
    body: 'CI failed on the default branch',
    summary: 'CI failed on the default branch',
    payload: {},
    snapshotMetadata: {},
    snapshotText: null,
    diffText: null,
    objectKey: 'ci/default',
    queryScope: { pipeline: 'default' },
    tags: ['ci'],
    ...(wakeOnDelivery === undefined ? {} : { wakeOnDelivery }),
    // A high event must be past the 15s settle window to be deliverable (002
    // §9.1); a normal event surfaces immediately as a reminder.
    createdAt: new Date(Date.now() - (urgency === 'high' ? 20_000 : 1_000)),
  };
  store.insertEvent(event);
  if (includeNormalVeto) {
    store.insertEvent({
      ...event,
      urgency: 'normal',
      objectKey: 'ci/other',
      wakeOnDelivery: false,
    });
  }
  return {
    runtime,
    store,
    sessionId: session.id,
    workspacePath,
    hookStatePath: session.hookStatePath,
  };
}

/** The single event's delivery state as `events list` would report it. */
function deliveryState(h: Harness): string | undefined {
  const [event] = h.runtime.listEvents({ sessionId: h.sessionId });
  return event?.deliveryState;
}

function unreadCount(h: Harness): number {
  return h.runtime.listEvents({ sessionId: h.sessionId, unreadOnly: true })
    .length;
}

describe('reserve → commit/release delivery semantics (issue #300)', () => {
  it('supplies wake consent for a reminder that has no event summaries', () => {
    const h = makeHarness({ urgency: 'normal', wakeOnDelivery: true });
    expect(
      h.runtime.reserveDelivery(h.sessionId, 'turn-interruptible'),
    ).toMatchObject({
      canWake: true,
      claim: { urgency: 'normal', events: [] },
    });
  });

  it('vetoes wake for a coalesced normal row absent from the event summaries', () => {
    const h = makeHarness({ wakeOnDelivery: true, includeNormalVeto: true });
    expect(
      h.runtime.reserveDelivery(h.sessionId, 'turn-interruptible'),
    ).toMatchObject({
      canWake: false,
      claim: {
        urgency: 'high',
        events: [expect.objectContaining({ urgency: 'high' })],
        coalescedNormalCount: 1,
      },
    });
  });

  it('uses the original lease deadline and preserves liveness for a passive reservation', () => {
    const h = makeHarness({ reservationTtlMs: 10_000 });
    const touch = vi.spyOn(h.store, 'touchSession');
    const initial = h.store.getSessionById(h.sessionId).lastActiveAt;
    const before = Date.now();
    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
      undefined,
      { passive: true },
    );
    expect(reservation?.canWake).toBe(false);
    expect(reservation?.expiresAt).toBeGreaterThanOrEqual(before + 10_000);
    expect(reservation?.expiresAt).toBeLessThanOrEqual(Date.now() + 10_000);
    expect(h.store.getSessionById(h.sessionId).lastActiveAt).toEqual(initial);
    expect(touch).not.toHaveBeenCalled();
  });

  it('reserveDelivery renders the claim but does NOT mark the rows claimed', () => {
    const h = makeHarness();

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );

    // The reserved claim is exactly what a direct claim would surface.
    expect(reservation).not.toBeNull();
    expect(reservation?.reservationId).toBeTruthy();
    expect(reservation?.claim.urgency).toBe('high');
    expect(reservation?.claim.events).toHaveLength(1);
    expect(reservation?.claim.events[0]?.title).toBe('CI failed');

    // But the row is NOT yet claimed: still unread AND unclaimed ("was surfaced"
    // is only stamped at commit — criterion 5).
    expect(deliveryState(h)).toBe('unread');
    expect(unreadCount(h)).toBe(1);
  });

  it('a leased row is hidden from a concurrent claim (hook/channel race, dedup)', () => {
    const h = makeHarness();

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    expect(reservation).not.toBeNull();

    // While the reservation is outstanding, the hook transport's claim finds
    // nothing to surface — the channel is mid-surfacing this row, so it must not
    // be double-surfaced (006 §4.5).
    expect(
      h.runtime.claimDelivery(h.sessionId, 'turn-interruptible'),
    ).toBeNull();
    // previewSettledHighDelivery (the hook sizing path) agrees.
    expect(h.runtime.previewSettledHighDelivery(h.sessionId)).toHaveLength(0);
  });

  it('commitDelivery marks the reserved rows claimed but NOT acknowledged', () => {
    const h = makeHarness();

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    if (!reservation) throw new Error('expected a reservation');

    const committed = h.runtime.commitDelivery(reservation.reservationId);
    expect(committed?.events).toHaveLength(1);

    // Now claimed ("was surfaced"), and deduped: a subsequent claim surfaces
    // nothing (criterion 3).
    expect(deliveryState(h)).toBe('claimed');
    expect(
      h.runtime.claimDelivery(h.sessionId, 'turn-interruptible'),
    ).toBeNull();
    // Claiming is never acknowledgement (BP2 / criterion 5): still unread.
    expect(unreadCount(h)).toBe(1);
  });

  it('releaseDelivery returns the rows to the hook path (failed-push fallback)', () => {
    const h = makeHarness();

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    if (!reservation) throw new Error('expected a reservation');

    // Simulate a rejected/disconnected push: release without committing.
    h.runtime.releaseDelivery(reservation.reservationId);

    // The row was never claimed, so the hook transport now surfaces it
    // (criterion 2: failed pushes become eligible for immediate hook fallback).
    expect(deliveryState(h)).toBe('unread');
    const fallback = h.runtime.claimDelivery(h.sessionId, 'turn-interruptible');
    expect(fallback?.events).toHaveLength(1);
    expect(deliveryState(h)).toBe('claimed');
  });

  it('a released reservation is re-reservable (retry after a failed push)', () => {
    const h = makeHarness();

    const first = h.runtime.reserveDelivery(h.sessionId, 'turn-interruptible');
    if (!first) throw new Error('expected a reservation');
    h.runtime.releaseDelivery(first.reservationId);

    // Next poll reserves the same delivery again and, this time, commits it.
    const retry = h.runtime.reserveDelivery(h.sessionId, 'turn-interruptible');
    expect(retry?.claim.events).toHaveLength(1);
    if (!retry) throw new Error('expected a retry reservation');
    expect(retry.reservationId).not.toBe(first.reservationId);
    expect(h.runtime.commitDelivery(retry.reservationId)).not.toBeNull();
    expect(deliveryState(h)).toBe('claimed');
  });

  it('an expired reservation self-heals: rows return to pending, commit is a no-op', () => {
    // TTL 0 → the lease is void the instant it is taken.
    const h = makeHarness({ reservationTtlMs: 0 });

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    if (!reservation) throw new Error('expected a reservation');

    // The lease has already expired, so the row is visible to the hook path
    // again (a crashed reserve must not hide it forever).
    expect(h.runtime.previewSettledHighDelivery(h.sessionId)).toHaveLength(1);

    // Committing an expired reservation claims nothing (safe no-op) — the rows
    // may already have re-delivered via the hook path.
    expect(h.runtime.commitDelivery(reservation.reservationId)).toBeNull();
    expect(deliveryState(h)).toBe('unread');
  });

  it('commitDelivery is single-use: a second commit is a no-op', () => {
    const h = makeHarness();

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    if (!reservation) throw new Error('expected a reservation');

    expect(h.runtime.commitDelivery(reservation.reservationId)).not.toBeNull();
    expect(h.runtime.commitDelivery(reservation.reservationId)).toBeNull();
  });

  it('reserveDelivery returns null when nothing is pending', () => {
    const h = makeHarness();
    // Claim the only event so nothing is left pending.
    h.runtime.claimDelivery(h.sessionId, 'turn-interruptible');
    expect(
      h.runtime.reserveDelivery(h.sessionId, 'turn-interruptible'),
    ).toBeNull();
  });
});

describe('diagnostics and hook-state are lease-aware (issue #300)', () => {
  it('refreshHookState hides a leased row from hasPendingHigh, and restores it on release', () => {
    const h = makeHarness(); // settled high event

    // Before any reservation the settled high row is pending.
    expect(h.runtime.refreshHookState(h.sessionId).hasPendingHigh).toBe(true);

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    if (!reservation) throw new Error('expected a reservation');

    // While leased, the row is not independently claimable, so the hook-state
    // projection must not advertise it as pending — otherwise the file would
    // disagree with the (lease-aware) claim decision.
    expect(h.runtime.refreshHookState(h.sessionId).hasPendingHigh).toBe(false);
    // reserveDelivery refreshed the persisted projection too.
    const persisted = JSON.parse(readFileSync(h.hookStatePath, 'utf-8')) as {
      hasPendingHigh: boolean;
    };
    expect(persisted.hasPendingHigh).toBe(false);

    // Releasing returns the row to pending and refreshes the projection back.
    h.runtime.releaseDelivery(reservation.reservationId);
    expect(h.runtime.refreshHookState(h.sessionId).hasPendingHigh).toBe(true);
    const restored = JSON.parse(readFileSync(h.hookStatePath, 'utf-8')) as {
      hasPendingHigh: boolean;
    };
    expect(restored.hasPendingHigh).toBe(true);
  });

  it('diagnoseHookDelivery reports the leased reminder as suppressed, consistent with the claim decision', () => {
    const h = makeHarness({ urgency: 'normal' });

    // Nothing claimed yet: the normal reminder would fire, so no hold.
    expect(
      h.runtime.diagnoseHookDelivery(h.sessionId, 'turn-interruptible').holds,
    ).toHaveLength(0);

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    if (!reservation) throw new Error('expected a reservation');

    // Leased → pendingForClaim excludes it, so the diagnosis reports the reminder
    // as held (the channel is surfacing it) rather than claiming it would fire —
    // matching what claimDelivery would now decide (null).
    const holds = h.runtime.diagnoseHookDelivery(
      h.sessionId,
      'turn-interruptible',
    ).holds;
    expect(holds).toHaveLength(1);
    expect(holds[0]?.urgency).toBe('normal');
    // Regression (PR #445 review round 10, issue #300): the lease is not a
    // durable claim — it must be reported as `reserved-in-flight`, never
    // `already-claimed`, and the message must never recommend `events ack`
    // (acknowledging a still-leased row before the push resolves would
    // permanently lose it if the push then fails).
    expect(holds[0]?.reason).toBe('reserved-in-flight');
    expect(holds[0]?.leasedCount).toBe(1);
    expect(holds[0]?.message).not.toContain('agentmonitors events ack');
    expect(
      h.runtime.claimDelivery(h.sessionId, 'turn-interruptible'),
    ).toBeNull();

    // Released → the reminder would fire again, so the hold clears.
    h.runtime.releaseDelivery(reservation.reservationId);
    expect(
      h.runtime.diagnoseHookDelivery(h.sessionId, 'turn-interruptible').holds,
    ).toHaveLength(0);
  });

  /**
   * Regression for issue #425 review round 13: `diagnoseHookDelivery` computed
   * `claimedEventIds` as unread MINUS `pendingForClaim`, but `pendingForClaim`
   * intentionally hides LEASED (reserved-but-not-yet-claimed) rows too — so a
   * merely-leased event was misclassified as "claimed" and named in
   * `claimedEventIds`. `doctor`'s scoped-ack remediation acknowledges exactly
   * those ids; acknowledging a never-claimed, never-surfaced event makes it
   * permanently unclaimable once the reservation later releases (`claimDelivery`
   * finds it already acknowledged and never redelivers it). Proven here for
   * both reminder bands the diagnosis covers: `normal` (`turn-interruptible`)
   * and `low` (`turn-idle`).
   */
  it.each([
    { urgency: 'normal', lifecycle: 'turn-interruptible' },
    { urgency: 'low', lifecycle: 'turn-idle' },
  ] as const)(
    'a leased-but-unclaimed $urgency event is never named in claimedEventIds, so scoped-ack + release still redelivers it',
    ({ urgency, lifecycle }) => {
      const h = makeHarness({ urgency });

      const reservation = h.runtime.reserveDelivery(h.sessionId, lifecycle);
      if (!reservation) throw new Error('expected a reservation');

      const holds = h.runtime.diagnoseHookDelivery(
        h.sessionId,
        lifecycle,
      ).holds;
      expect(holds).toHaveLength(1);
      // The event is only LEASED, never claimed (`commitDelivery` never ran) —
      // it must not be named as a "claimed" id a scoped ack should clear.
      expect(holds[0]?.claimedEventIds ?? []).toEqual([]);

      // Acknowledge exactly the (empty) scoped remediation id set doctor would
      // build from `claimedEventIds` — this must be a no-op, not an
      // acknowledge-everything fallback (an empty array is NOT `undefined`).
      h.runtime.acknowledgeSession(
        h.sessionId,
        holds[0]?.claimedEventIds ?? [],
      );

      // Simulate the failed push this reservation represents: release it.
      h.runtime.releaseDelivery(reservation.reservationId);

      // The event must still be claimable — the bug this guards against would
      // have acknowledged it above (unreadCount would drop to 0), so the
      // reminder guard (pendingCount > 0 && pendingCount === unreadCount)
      // would then see no unread work at all and return null instead.
      expect(unreadCount(h)).toBe(1);
      const redelivered = h.runtime.claimDelivery(h.sessionId, lifecycle);
      expect(redelivered).not.toBeNull();
      expect(redelivered?.urgency).toBe(urgency);
      expect(deliveryState(h)).toBe('claimed');
    },
  );

  // Regression (PR #445 review round 10, issue #300): `acknowledgeSession`
  // (no explicit eventIds — the "ack everything unread" path a diagnostic
  // message might send a user to) must NOT sweep a row that is currently only
  // LEASED by an outstanding reservation. If it did, a subsequent
  // `releaseDelivery` (rejected/disconnected push) would return the row to
  // `pending` already (wrongly) acknowledged — permanently unable to
  // redeliver, even though the runtime's own recovery path expects a released
  // lease to make the row claimable again.
  it('acknowledgeSession (no eventIds) does not acknowledge a row that is only leased, not claimed', () => {
    const h = makeHarness({ urgency: 'normal' });

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    if (!reservation) throw new Error('expected a reservation');

    // Simulate the literal remedy a user might run against the whole session
    // while the push is still in flight.
    h.runtime.acknowledgeSession(h.sessionId);

    // The leased row must still be unread (not acknowledged) ...
    expect(deliveryState(h)).toBe('unread');
    expect(unreadCount(h)).toBe(1);

    // ... so when the push then fails and the lease is released, the row is
    // genuinely still pending and claimable — not lost. (A `normal` claim
    // renders as the coalesced reminder — no per-event bodies — so assert via
    // delivery state/claim outcome rather than `events`.)
    h.runtime.releaseDelivery(reservation.reservationId);
    expect(deliveryState(h)).toBe('unread');
    const fallback = h.runtime.claimDelivery(h.sessionId, 'turn-interruptible');
    expect(fallback).not.toBeNull();
    expect(deliveryState(h)).toBe('claimed');
  });

  it('acknowledgeSession with an explicit eventIds still acknowledges a caller-named leased row (scoped ack is a deliberate opt-in)', () => {
    const h = makeHarness({ urgency: 'normal' });

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    if (!reservation) throw new Error('expected a reservation');

    const [event] = h.runtime.listEvents({ sessionId: h.sessionId });
    if (!event) throw new Error('expected the seeded event');

    h.runtime.acknowledgeSession(h.sessionId, [event.id]);

    expect(deliveryState(h)).toBe('acknowledged');
  });
});

/**
 * A reminder is never delivered for a session with no unread rows (issue #473,
 * 002 §9.2). Decide time requires pending ⊂ unread, and ack-all skips rows an
 * outstanding reservation holds, so a session-wide acknowledgement cannot empty
 * a reminder between reservation and push.
 *
 * @see docs/specs/002-runtime-delivery.md §7 (unread / claimed / acknowledged)
 * @see docs/specs/002-runtime-delivery.md §9.2 (generic reminders)
 */
describe('a reminder is never delivered for a session with no unread rows (issue #473)', () => {
  it('#473: ack-all between reserve and commit leaves the reserved row unread, and the reminder reports at least one unread', () => {
    const h = makeHarness({ urgency: 'normal' });

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    if (!reservation) throw new Error('expected a reservation');
    // 002 §9.2: the reminder's count is the session's unread total at decide time.
    expect(reservation.claim.unreadCounts.total).toBeGreaterThanOrEqual(1);

    h.runtime.acknowledgeSession(h.sessionId);

    // 002 §7: the reserved row was not acknowledged, so it is still unread.
    expect(deliveryState(h)).toBe('unread');
    expect(unreadCount(h)).toBe(1);

    h.runtime.commitDelivery(reservation.reservationId);
    // Committed means surfaced (claimed), never acknowledged (002 §7).
    expect(deliveryState(h)).toBe('claimed');
    expect(unreadCount(h)).toBe(1);
  });

  it('#473: a hook claim followed by ack-all leaves nothing for the next claim to deliver', () => {
    const h = makeHarness({ urgency: 'normal' });

    const first = h.runtime.claimDelivery(h.sessionId, 'turn-interruptible');
    expect(first).not.toBeNull();

    h.runtime.acknowledgeSession(h.sessionId);

    expect(unreadCount(h)).toBe(0);
    expect(
      h.runtime.claimDelivery(h.sessionId, 'turn-interruptible'),
    ).toBeNull();
  });

  it('#473: reserve, ack-all, then release makes the protected row deliverable as a reminder with one unread', () => {
    const h = makeHarness({ urgency: 'normal' });

    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    if (!reservation) throw new Error('expected a reservation');
    h.runtime.acknowledgeSession(h.sessionId);
    h.runtime.releaseDelivery(reservation.reservationId);

    const next = h.runtime.claimDelivery(h.sessionId, 'turn-interruptible');
    expect(next).not.toBeNull();
    expect(next?.events).toHaveLength(0);
    expect(next?.unreadCounts.total).toBe(1);
  });
});

describe('an event retracted while its delivery is reserved (002 §2.8)', () => {
  it('commits and claims the events that remain', () => {
    const h = makeHarness({ includeNormalVeto: true });
    const [kept, retracted] = h.runtime.listEvents({ sessionId: h.sessionId });
    if (!kept || !retracted) throw new Error('expected two events');
    const reservation = h.runtime.reserveDelivery(h.sessionId, 'post-compact');
    if (!reservation) throw new Error('expected a reservation');
    h.runtime.retractObjectEvents({
      workspacePath: h.workspacePath,
      monitorId: retracted.monitorId,
      objectKey: retracted.objectKey ?? '',
      eventIds: [retracted.id],
    });

    expect(h.runtime.commitDelivery(reservation.reservationId)).not.toBeNull();

    expect(h.runtime.listEvents({ sessionId: h.sessionId })).toMatchObject([
      { id: kept.id, deliveryState: 'claimed' },
    ]);
  });

  it('delivers the older net event again when the rendered endpoint is gone', () => {
    const h = makeHarness();
    const [other] = h.runtime.listEvents({ sessionId: h.sessionId });
    if (!other) throw new Error('expected an event');
    const [real, scratch] = ['real', 'scratch'].map((state, index) => {
      const { id: _id, ...event } = other;
      return h.store.insertEvent({
        ...event,
        title: state,
        snapshotText: state,
        objectKey: 'ci/net',
        baselineStrategy: 'net',
        createdAt: new Date(Date.now() - 30_000 + index * 1_000),
      });
    });
    const reservation = h.runtime.reserveDelivery(
      h.sessionId,
      'turn-interruptible',
    );
    expect(reservation?.claim.events.map(({ title }) => title)).toEqual([
      'scratch',
      'CI failed',
    ]);
    h.runtime.retractObjectEvents({
      workspacePath: h.workspacePath,
      monitorId: other.monitorId,
      objectKey: 'ci/net',
      eventIds: [scratch?.id ?? ''],
    });
    h.runtime.commitDelivery(reservation?.reservationId ?? '');

    expect(
      h.runtime
        .claimDelivery(h.sessionId, 'turn-interruptible')
        ?.events.map(({ eventId }) => eventId),
    ).toEqual([real?.id]);
  });
});
