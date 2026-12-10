import { POST_MONITOR_ID } from '@agentmonitors/core';
import type {
  DeliveryClaim,
  DeliveryEventSummary,
  DeliveryLifecycle,
} from '@agentmonitors/core';
import {
  reserveSizedDeliveryForSelection,
  type BoundDeliverySizing,
  type DeliveryReservationSource,
} from './reserve-sized-delivery.js';

/** The observable result of a delivery cycle (006 §2.2). @internal */
export type DeliveryOutcome =
  | 'idle'
  | 'no-confirmation-source'
  | 'push-failed'
  | 'unconfirmed'
  | 'surfaced'
  | 'surfaced-uncommitted';

/** The host confirmed delivery and the commit result is unknown (006 §4.5.1). @internal */
export class DeliveryCommitUncertainError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** Host limits governing selection and rendering (006 §2.2). @internal */
export interface DeliveryCapabilities {
  contentLimit: {
    max: number;
    unit: 'utf8-bytes' | 'utf16-code-units';
  };
  acceptsDirectPosts: boolean;
  lifecycles: readonly DeliveryLifecycle[];
}

/** The host mechanism and the evidence it can provide (006 §2.2). @internal */
export interface DeliveryAdapter<Payload> {
  capabilities: DeliveryCapabilities;
  surface(payload: Payload): Promise<'confirmed' | 'unconfirmed' | 'failed'>;
}

/** The runtime operations behind a delivery, independent of IPC (006 §2.2). @internal */
export interface DeliveryReservationClient extends DeliveryReservationSource {
  preparePosts(
    reservationId: string,
    postIds: string[],
    truncatedEventId?: string,
  ): Promise<boolean>;
  commit(reservationId: string): Promise<DeliveryClaim | null>;
}

/** Measure content in the adapter's declared unit. @internal */
export type MeasureContent = (content: string) => number;

/** Pure render policy shared by sizing and output (006 §5.5). @internal */
export interface DeliveryRenderer<Payload> {
  canTruncateSingleEvent?: boolean;
  renderReminderFooter: BoundDeliverySizing['renderReminderFooter'];
  pack(
    events: DeliveryEventSummary[],
    cap: number,
    measure: MeasureContent,
  ): number;
  fit(
    events: DeliveryEventSummary[],
    moreDeferred: boolean,
    cap: number,
    measure: MeasureContent,
  ): ReturnType<BoundDeliverySizing['fit']>;
  render(
    claim: DeliveryClaim,
    moreDeferred: boolean,
    cap: number,
    measure: MeasureContent,
  ): { payload: Payload; presentedCount: number; truncatedEventId?: string };
}

/** Surface a sized reservation and commit only with host confirmation (006 §2.2). @internal */
export async function runDeliveryCycle<Payload extends { content: string }>(
  sessionId: string,
  lifecycle: DeliveryLifecycle,
  client: DeliveryReservationClient,
  renderer: DeliveryRenderer<Payload>,
  adapter: DeliveryAdapter<Payload>,
  onConfirmed?: () => void,
): Promise<DeliveryOutcome> {
  const { acceptsDirectPosts, contentLimit, lifecycles } = adapter.capabilities;
  if (!lifecycles.includes(lifecycle)) return 'idle';

  const cap = contentLimit.max;
  const measure: MeasureContent =
    contentLimit.unit === 'utf8-bytes'
      ? (content) => Buffer.byteLength(content, 'utf8')
      : (content) => content.length;
  const checkReminder = !renderer.canTruncateSingleEvent || !acceptsDirectPosts;
  const lease = await reserveSizedDeliveryForSelection(
    { sessionId, lifecycle, includeDirectPosts: acceptsDirectPosts },
    client,
    {
      cap,
      measure,
      selectWholeEvents:
        lifecycle === 'turn-interruptible' && !renderer.canTruncateSingleEvent,
      ...(checkReminder
        ? {
            reminderFits: (claim: DeliveryClaim) => {
              const { payload, presentedCount } = renderer.render(
                claim,
                false,
                cap,
                measure,
              );
              return presentedCount === 0 && measure(payload.content) <= cap;
            },
          }
        : {}),
      renderReminderFooter: renderer.renderReminderFooter,
      pack: (events, budget) => renderer.pack(events, budget, measure),
      fit: (events, moreDeferred, budget) =>
        renderer.fit(events, moreDeferred, budget, measure),
    },
  );
  if (!lease) return 'idle';

  const { claim, reservationId } = lease.reservation;
  const releaseBestEffort = () => lease.release().catch(() => undefined);
  let confirmed = false;
  try {
    const postIds = claim.events
      .filter((event) => event.monitorId === POST_MONITOR_ID)
      .map((event) => event.eventId);
    if (!acceptsDirectPosts && postIds.length > 0) {
      throw new Error('Reservation included unsupported direct posts');
    }
    const { payload, presentedCount, truncatedEventId } = renderer.render(
      claim,
      lease.moreDeferred,
      cap,
      measure,
    );
    if (
      presentedCount !== claim.events.length ||
      measure(payload.content) > cap
    ) {
      throw new Error('Rendered delivery did not fit its reservation');
    }
    // Preparing a post consumes its offer before output (006 §4.5.1).
    if (
      postIds.length > 0 &&
      !(await client.preparePosts(reservationId, postIds, truncatedEventId))
    ) {
      await lease.release();
      return 'idle';
    }

    const result = await Promise.resolve()
      .then(() => adapter.surface(payload))
      .catch(() => 'failed' as const);
    if (result !== 'confirmed') {
      await releaseBestEffort();
      return result === 'failed' ? 'push-failed' : 'unconfirmed';
    }

    confirmed = true;
    onConfirmed?.();
    try {
      const committed = await client.commit(reservationId);
      return committed === null ? 'surfaced-uncommitted' : 'surfaced';
    } catch (error) {
      throw new DeliveryCommitUncertainError(error);
    }
  } catch (error) {
    // A lost commit reply leaves the durable result uncertain (006 §4.5.1).
    if (!confirmed) await releaseBestEffort();
    throw error;
  } finally {
    lease.untrack();
  }
}
