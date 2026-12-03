import type {
  DeliveryEventSummary,
  DeliveryLifecycle,
} from '@agentmonitors/core';
import {
  deadlineWait,
  hookDeadlineSignal,
  releaseWithinHookDeadline,
  trackHookReservation,
} from './codex-hook-deadline.js';
import {
  previewCoalescedReminderClient,
  previewSettledHighDeliveryClient,
  releaseDeliveryClient,
  reserveDeliveryClient,
  type DaemonDeliveryReservation,
} from './runtime-client.js';

const MAX_RESERVE_ATTEMPTS = 3;

/** Renderer budget and sizing callbacks for a turn-interruptible delivery. @internal */
export interface DeliverySizing {
  cap: number;
  renderReminderFooter: (
    reminder: string | undefined,
    sessionId: string,
    socketPath: string,
  ) => string;
  pack: (events: DeliveryEventSummary[], cap: number) => number;
  fit: (
    events: DeliveryEventSummary[],
    moreDeferred: boolean,
    cap: number,
  ) => { fits: boolean; includedCount: number };
}

/** A reservation and its cleanup operations. @internal */
export interface DeliveryLease {
  reservation: DaemonDeliveryReservation;
  /** Release the lease at most once across timeout and failure handling. */
  release: () => Promise<void>;
  /** Remove the reservation from deadline cleanup after commit or release. */
  untrack: () => void;
  /** Producer workspace of each event still settled beyond the reservation. */
  deferredWorkspaces?: (string | null | undefined)[];
}

/** A lease accepted by the transport's sizing callbacks. @internal */
export interface SizedDelivery extends DeliveryLease {
  moreDeferred: boolean;
  /** Settled high-urgency event count from the accepted attempt's sizing preview. */
  previewCount: number;
}

async function discardLease(lease: DeliveryLease): Promise<void> {
  try {
    await releaseWithinHookDeadline(lease.release);
  } finally {
    lease.untrack();
  }
}

async function discardInvalidLease(
  lease: DeliveryLease,
  error: unknown,
): Promise<never> {
  const cleanupFailure = await discardLease(lease).catch(
    (releaseError: unknown) => ({ releaseError }),
  );
  if (cleanupFailure) {
    throw new AggregateError(
      [error, cleanupFailure.releaseError],
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  throw error;
}

/** Reserve a delivery, track deadline cleanup, and check for remaining settled work. @internal */
export async function reserveDeliveryWithCleanup(
  sessionId: string,
  lifecycle: DeliveryLifecycle,
  socketPath: string,
  maxEvents?: number,
): Promise<(DeliveryLease & { moreDeferred: boolean }) | null> {
  const reservation = await reserveDeliveryClient(
    sessionId,
    lifecycle,
    socketPath,
    maxEvents,
  );
  if (!reservation) return null;

  let releaseAttempt: Promise<void> | undefined;
  const release = (): Promise<void> =>
    (releaseAttempt ??= releaseDeliveryClient(
      reservation.reservationId,
      socketPath,
    ));
  // Use the raw reserve reply so a late reservation ID can still be released.
  if (hookDeadlineSignal()?.aborted) {
    await releaseWithinHookDeadline(release);
    return null;
  }
  const lease = {
    reservation,
    release,
    untrack: trackHookReservation(release),
  };
  try {
    const reservedIds = new Set(
      reservation.claim.events.map((event) => event.eventId),
    );
    const stillSettled = await deadlineWait(
      previewSettledHighDeliveryClient(sessionId, socketPath),
    );
    const deferredWorkspaces = stillSettled
      .filter((event) => !reservedIds.has(event.eventId))
      .map((event) => event.workspacePath);
    return {
      ...lease,
      moreDeferred: deferredWorkspaces.length > 0,
      deferredWorkspaces,
    };
  } catch (error) {
    return discardInvalidLease(lease, error);
  }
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
  { cap, renderReminderFooter, pack, fit }: DeliverySizing,
): Promise<SizedDelivery | null> {
  let forcedCap: number | undefined;
  for (let attempt = 1; attempt <= MAX_RESERVE_ATTEMPTS; attempt++) {
    const [preview, reminder] = await deadlineWait(
      Promise.all([
        previewSettledHighDeliveryClient(sessionId, socketPath),
        previewCoalescedReminderClient(sessionId, socketPath),
      ]),
    );
    const previewCount = preview.length;
    // Keep a measured cap even if the next preview races empty. On the last
    // attempt the renderer's single-event truncation ensures forward progress.
    let maxEvents = forcedCap;
    if (attempt === MAX_RESERVE_ATTEMPTS) {
      maxEvents = 1;
    } else if (previewCount > 0) {
      const footer = renderReminderFooter(reminder, sessionId, socketPath);
      const packedCount = pack(preview, cap - footer.length);
      maxEvents = Math.max(1, Math.min(packedCount, forcedCap ?? packedCount));
    }
    const lease = await reserveDeliveryWithCleanup(
      sessionId,
      'turn-interruptible',
      socketPath,
      maxEvents,
    );
    if (!lease) return null;

    const claim = lease.reservation.claim;
    const { events, coalescedReminder } = claim;
    if (events.length === 0) {
      return { ...lease, previewCount };
    }

    let claimFit: ReturnType<DeliverySizing['fit']>;
    try {
      const footer = renderReminderFooter(
        coalescedReminder,
        claim.sessionId,
        socketPath,
      );
      const claimCap = cap - footer.length;
      claimFit = fit(events, lease.moreDeferred, claimCap);
    } catch (error) {
      return discardInvalidLease(lease, error);
    }
    if (claimFit.fits) return { ...lease, previewCount };

    // Retry only after release succeeds so an oversized lease cannot be lost.
    await discardLease(lease);
    forcedCap = Math.max(1, claimFit.includedCount);
  }
  return null;
}
