import { POST_MONITOR_ID } from '@agentmonitors/core';
import type {
  DeliveryReservation,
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
  reserveSelectedDeliveryClient,
} from './runtime-client.js';
import { MAX_COLLECTION_ENTRIES } from './input-limits.js';

const MAX_RESERVE_ATTEMPTS = 3;

/** The reservation data required to size and surface a delivery. @internal */
export type ReservedDelivery = Pick<
  DeliveryReservation,
  'reservationId' | 'claim'
>;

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

/** Renderer sizing with any transport context already bound. @internal */
export interface BoundDeliverySizing extends Omit<
  DeliverySizing,
  'renderReminderFooter'
> {
  measure?: (text: string) => number;
  selectWholeEvents?: boolean;
  renderReminderFooter: (
    reminder: string | undefined,
    sessionId: string,
  ) => string;
}

/** Eligibility constraints for both previews and reservations (006 §2.2). @internal */
export interface DeliverySelection {
  sessionId: string;
  lifecycle: DeliveryLifecycle;
  includeDirectPosts: boolean;
}

/** The reservation operations used by the sizing loop (006 §5.5). @internal */
export interface DeliveryReservationSource {
  previewEvents(selection: DeliverySelection): Promise<DeliveryEventSummary[]>;
  previewReminder(selection: DeliverySelection): Promise<string | undefined>;
  /** Apply eligibility and any event selection before leasing rows. */
  reserve(
    selection: DeliverySelection,
    maxEvents?: number,
    eventIds?: string[],
  ): Promise<ReservedDelivery | null>;
  release(reservationId: string): Promise<void>;
}

/** Bind the daemon socket used by the hook and channel reservation paths. @internal */
export function socketDeliveryReservationSource(
  socketPath: string,
): DeliveryReservationSource {
  return {
    previewEvents({ sessionId, includeDirectPosts }) {
      const preview = previewSettledHighDeliveryClient(sessionId, socketPath);
      return includeDirectPosts
        ? preview
        : preview.then((events) =>
            events.filter((event) => event.monitorId !== POST_MONITOR_ID),
          );
    },
    previewReminder: ({ sessionId }) =>
      previewCoalescedReminderClient(sessionId, socketPath),
    reserve: (
      { sessionId, lifecycle, includeDirectPosts },
      maxEvents,
      eventIds,
    ) => {
      if (eventIds !== undefined) {
        return reserveSelectedDeliveryClient(sessionId, socketPath, eventIds);
      }
      if (!includeDirectPosts) {
        throw new Error(
          'The socket reservation protocol requires direct-post support',
        );
      }
      return reserveDeliveryClient(sessionId, lifecycle, socketPath, maxEvents);
    },
    release: (id) => releaseDeliveryClient(id, socketPath),
  };
}

/** A reservation and its cleanup operations. @internal */
export interface DeliveryLease {
  reservation: ReservedDelivery;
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
async function reserveAndRecheck(
  selection: DeliverySelection,
  client: DeliveryReservationSource,
  maxEvents?: number,
  eventIds?: string[],
): Promise<SizedDelivery | null> {
  const reservation =
    eventIds === undefined
      ? await client.reserve(selection, maxEvents)
      : await client.reserve(selection, maxEvents, eventIds);
  if (!reservation) return null;

  let releaseAttempt: Promise<void> | undefined;
  const release = (): Promise<void> =>
    (releaseAttempt ??= client.release(reservation.reservationId));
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
    const stillSettled = await deadlineWait(client.previewEvents(selection));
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

/** Reserve a socket delivery with deadline cleanup and deferral metadata. @internal */
export function reserveDeliveryWithCleanup(
  sessionId: string,
  lifecycle: DeliveryLifecycle,
  socketPath: string,
  maxEvents?: number,
): Promise<SizedDelivery | null> {
  return reserveAndRecheck(
    { sessionId, lifecycle, includeDirectPosts: true },
    socketDeliveryReservationSource(socketPath),
    maxEvents,
  );
}

/** Size a turn-interruptible delivery over the daemon socket. @internal */
export function reserveSizedDelivery(
  sessionId: string,
  socketPath: string,
  sizing: DeliverySizing,
): Promise<SizedDelivery | null> {
  return reserveSizedDeliveryForSelection(
    { sessionId, lifecycle: 'turn-interruptible', includeDirectPosts: true },
    socketDeliveryReservationSource(socketPath),
    {
      ...sizing,
      renderReminderFooter: (reminder, id) =>
        sizing.renderReminderFooter(reminder, id, socketPath),
    },
  );
}

function selectWholeEventIds(
  events: DeliveryEventSummary[],
  budget: number,
  limit: number,
  pack: DeliverySizing['pack'],
  fit: DeliverySizing['fit'],
): string[] {
  if (events.length === 0) return [];
  if (events.length <= limit && fit(events, false, budget).fits) {
    return events.map((event) => event.eventId);
  }
  const eligible = events.filter((event) => fit([event], true, budget).fits);
  if (eligible.length === 0) return [];
  const planned = eligible.slice(
    0,
    Math.min(limit, Math.max(1, pack(eligible, budget))),
  );
  const { fits, includedCount } = fit(planned, true, budget);
  // The first event was measured with the deferral marker before packing (006 §5.5).
  return (fits ? planned : planned.slice(0, Math.max(1, includedCount))).map(
    (event) => event.eventId,
  );
}

/**
 * Lease a delivery that fits the transport's renderer (006 §5.5).
 * Pending work can change between preview and reserve, so validate the reserved
 * events and recheck for any additional settled work before returning the lease.
 *
 * @internal
 */
export async function reserveSizedDeliveryForSelection(
  selection: DeliverySelection,
  client: DeliveryReservationSource,
  {
    cap,
    measure = (text) => text.length,
    selectWholeEvents = false,
    renderReminderFooter,
    pack,
    fit,
  }: BoundDeliverySizing,
): Promise<SizedDelivery | null> {
  let forcedCap: number | undefined;
  for (let attempt = 1; attempt <= MAX_RESERVE_ATTEMPTS; attempt++) {
    const [preview, reminder] = await deadlineWait(
      Promise.all([
        client.previewEvents(selection),
        client.previewReminder(selection),
      ]),
    );
    let maxEvents = forcedCap;
    let eventIds: string[] | undefined;
    if (selectWholeEvents) {
      const footer = renderReminderFooter(reminder, selection.sessionId);
      const limit = Math.min(
        attempt === MAX_RESERVE_ATTEMPTS
          ? 1
          : (forcedCap ?? MAX_COLLECTION_ENTRIES),
        MAX_COLLECTION_ENTRIES,
      );
      eventIds = selectWholeEventIds(
        preview,
        cap - measure(footer),
        limit,
        pack,
        fit,
      );
      if (preview.length > 0 && eventIds.length === 0) return null;
      maxEvents = undefined;
    } else if (attempt === MAX_RESERVE_ATTEMPTS) {
      // The truncating renderer can surface a single event under its cap (006 §5.5).
      maxEvents = 1;
    } else if (preview.length > 0) {
      const footer = renderReminderFooter(reminder, selection.sessionId);
      const packedCount = pack(preview, cap - measure(footer));
      maxEvents = Math.max(1, Math.min(packedCount, forcedCap ?? packedCount));
    }
    const lease = await reserveAndRecheck(
      selection,
      client,
      maxEvents,
      eventIds,
    );
    if (!lease) return null;

    const claim = lease.reservation.claim;
    const { events, coalescedReminder } = claim;
    if (events.length === 0) {
      return lease;
    }

    let claimFit: ReturnType<DeliverySizing['fit']>;
    try {
      const footer = renderReminderFooter(coalescedReminder, claim.sessionId);
      const claimCap = cap - measure(footer);
      claimFit = fit(events, lease.moreDeferred, claimCap);
    } catch (error) {
      return discardInvalidLease(lease, error);
    }
    if (claimFit.fits) return lease;

    // Retry only after release succeeds so an oversized lease cannot be lost.
    await discardLease(lease);
    forcedCap = Math.max(1, claimFit.includedCount);
  }
  return null;
}
