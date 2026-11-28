import type {
  DeliveryEventSummary,
  DeliveryReservation,
} from '@agentmonitors/core';
import {
  previewCoalescedReminderClient,
  previewSettledHighDeliveryClient,
  releaseDeliveryClient,
  reserveDeliveryClient,
} from './runtime-client.js';

const MAX_RESERVE_ATTEMPTS = 3;

/** Renderer budget and sizing callbacks for a turn-interruptible delivery. @internal */
export interface DeliverySizing {
  cap: number;
  pack: (events: DeliveryEventSummary[], cap: number) => number;
  fit: (
    events: DeliveryEventSummary[],
    moreDeferred: boolean,
    cap: number,
  ) => { fits: boolean; includedCount: number };
}

/** A lease accepted by the transport's sizing callbacks. @internal */
export interface SizedDelivery {
  reservation: DeliveryReservation;
  moreDeferred: boolean;
  /** Settled high-urgency event count from the accepted attempt's sizing preview. */
  previewCount: number;
}

/** Budget for the raw reminder and the blank line that precedes it. */
function reminderFooterLength(reminder: string | undefined): number {
  return reminder ? reminder.length + 2 : 0;
}

/**
 * Lease a turn-interruptible delivery that fits the transport's renderer (006 §5.5).
 * Pending work can change between preview and reserve, so validate the reserved
 * events and recheck for any additional settled work before returning the lease.
 *
 * @internal
 */
export async function reserveSizedDelivery(
  sessionId: string,
  socketPath: string,
  { cap, pack, fit }: DeliverySizing,
): Promise<SizedDelivery | null> {
  let forcedCap: number | undefined;
  for (let attempt = 1; attempt <= MAX_RESERVE_ATTEMPTS; attempt++) {
    const [preview, reminder] = await Promise.all([
      previewSettledHighDeliveryClient(sessionId, socketPath),
      previewCoalescedReminderClient(sessionId, socketPath),
    ]);
    const previewCount = preview.length;
    // Keep a measured cap even if the next preview races empty. On the last
    // attempt the renderer's single-event truncation ensures forward progress.
    let maxEvents = forcedCap;
    if (attempt === MAX_RESERVE_ATTEMPTS) {
      maxEvents = 1;
    } else if (previewCount > 0) {
      const packedCount = pack(preview, cap - reminderFooterLength(reminder));
      maxEvents = Math.max(1, Math.min(packedCount, forcedCap ?? packedCount));
    }
    let moreDeferred = maxEvents !== undefined && maxEvents < previewCount;

    const reservation = await reserveDeliveryClient(
      sessionId,
      'turn-interruptible',
      socketPath,
      maxEvents,
    );
    if (!reservation) return null;

    const { events, coalescedReminder } = reservation.claim;
    // Another caller can take the previewed events before reserve falls back
    // to a reminder. That reminder needs no event sizing or deferral marker.
    if (events.length === 0) {
      return { reservation, moreDeferred: false, previewCount };
    }

    const claimCap = cap - reminderFooterLength(coalescedReminder);
    let claimFit: ReturnType<DeliverySizing['fit']>;
    try {
      claimFit = fit(events, moreDeferred, claimCap);
      if (claimFit.fits && !moreDeferred) {
        const reservedIds = new Set(events.map((event) => event.eventId));
        const stillSettled = await previewSettledHighDeliveryClient(
          sessionId,
          socketPath,
        );
        moreDeferred = stillSettled.some(
          (event) => !reservedIds.has(event.eventId),
        );
        // A newly needed marker reduces the budget for the reserved events.
        if (moreDeferred) claimFit = fit(events, moreDeferred, claimCap);
      }
    } catch (error) {
      await releaseDeliveryClient(reservation.reservationId, socketPath);
      throw error;
    }
    if (claimFit.fits) return { reservation, moreDeferred, previewCount };

    // Retry only after release succeeds so an oversized lease cannot be lost.
    await releaseDeliveryClient(reservation.reservationId, socketPath);
    forcedCap = Math.max(1, claimFit.includedCount);
  }
  return null;
}
