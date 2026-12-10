import {
  POST_MONITOR_ID,
  type DeliveryClaim,
  type DeliveryEventSummary,
} from '@agentmonitors/core';
import { describe, expect, it, vi } from 'vitest';
import {
  runDeliveryCycle,
  type DeliveryAdapter,
  type DeliveryRenderer,
} from './delivery-core.js';
import type {
  DeliveryReservationConstraints,
  DeliverySelection,
} from './reserve-sized-delivery.js';

interface Payload {
  content: string;
}
const SESSION = 'session-1';
const LIFECYCLE = 'turn-interruptible';
const RESERVATION = 'lease-1';

function event(
  eventId: string,
  body: string,
  monitorId = 'monitor-1',
): DeliveryEventSummary {
  return {
    eventId,
    body,
    monitorId,
    title: 'Update',
    summary: 'Update',
    urgency: 'high',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function setup(events: DeliveryEventSummary[]) {
  const eligible = ({ includeDirectPosts }: DeliverySelection) =>
    events.filter(
      (entry) => includeDirectPosts || entry.monitorId !== POST_MONITOR_ID,
    );
  const claim: DeliveryClaim = {
    sessionId: SESSION,
    lifecycle: LIFECYCLE,
    mode: 'delivery',
    urgency: 'high',
    message: 'Update',
    unreadCounts: {
      low: 0,
      normal: 0,
      high: events.length,
      total: events.length,
    },
    events,
  };
  const client = {
    previewDelivery: vi.fn(async (selection: DeliverySelection) => ({
      ...claim,
      events: eligible(selection),
    })),
    previewEvents: vi.fn(async (selection: DeliverySelection) =>
      eligible(selection),
    ),
    previewReminder: vi.fn(async () => undefined),
    reserve: vi.fn(
      async (
        selection: DeliverySelection,
        { maxEvents, eventIds }: DeliveryReservationConstraints,
      ) => ({
        reservationId: RESERVATION,
        claim: {
          ...claim,
          events: eligible(selection)
            .filter((event) => eventIds?.includes(event.eventId) ?? true)
            .slice(0, maxEvents),
        },
      }),
    ),
    release: vi.fn(async (_id: string) => undefined),
    preparePosts: vi.fn(
      async (_id: string, _postIds: string[], _truncatedId?: string) => true,
    ),
    commit: vi.fn(async (_id: string): Promise<DeliveryClaim | null> => claim),
  };
  const text = (entries: DeliveryEventSummary[]) =>
    entries.map(({ body }) => body).join('\n');
  const renderer: DeliveryRenderer<Payload> = {
    renderReminderFooter: () => '',
    pack: (entries, cap, measure) =>
      entries.filter(
        (_entry, index) => measure(text(entries.slice(0, index + 1))) <= cap,
      ).length,
    fit: (entries, _moreDeferred, cap, measure) => ({
      fits: measure(text(entries)) <= cap,
      includedCount: entries.length,
    }),
    render: (delivery) => ({
      payload: { content: text(delivery.events) },
      presentedCount: delivery.events.length,
    }),
  };
  const adapter = {
    capabilities: {
      acceptsDirectPosts: true,
      lifecycles: [LIFECYCLE],
      contentLimit: { max: 20, unit: 'utf8-bytes' },
    },
    surface: vi
      .fn<DeliveryAdapter<Payload>['surface']>()
      .mockResolvedValue('confirmed'),
  } satisfies DeliveryAdapter<Payload>;
  return { client, renderer, adapter };
}

describe('delivery core (006 §2.2)', () => {
  it('prepares the direct-post offer before sending and waits for confirmation before committing', async () => {
    const { client, renderer, adapter } = setup([
      event('post', 'message', POST_MONITOR_ID),
    ]);
    const started = Promise.withResolvers<undefined>();
    const confirmation = Promise.withResolvers<'confirmed'>();
    adapter.surface.mockImplementation(async () => {
      started.resolve(undefined);
      return confirmation.promise;
    });

    const result = runDeliveryCycle(
      SESSION,
      LIFECYCLE,
      client,
      renderer,
      adapter,
    );
    await started.promise;
    expect(client.preparePosts).toHaveBeenCalledExactlyOnceWith(
      RESERVATION,
      ['post'],
      undefined,
    );
    expect(client.preparePosts).toHaveBeenCalledBefore(adapter.surface);
    expect(client.commit).not.toHaveBeenCalled();

    confirmation.resolve('confirmed');
    await expect(result).resolves.toBe('surfaced');
    expect(client.commit).toHaveBeenCalledExactlyOnceWith(RESERVATION);
    expect(client.release).not.toHaveBeenCalled();
  });

  it.each([
    ['failed', 'push-failed'],
    ['unconfirmed', 'unconfirmed'],
  ] as const)(
    'releases a %s delivery without committing',
    async (surfaceResult, outcome) => {
      const { client, renderer, adapter } = setup([event('one', 'update')]);
      adapter.surface.mockResolvedValue(surfaceResult);

      await expect(
        runDeliveryCycle(SESSION, LIFECYCLE, client, renderer, adapter),
      ).resolves.toBe(outcome);
      expect(adapter.surface).toHaveBeenCalledBefore(client.release);
      expect(client.release).toHaveBeenCalledExactlyOnceWith(RESERVATION);
      expect(client.commit).not.toHaveBeenCalled();
    },
  );

  it('reports confirmed output with a lapsed lease separately', async () => {
    const { client, renderer, adapter } = setup([event('one', 'update')]);
    client.commit.mockResolvedValue(null);

    await expect(
      runDeliveryCycle(SESSION, LIFECYCLE, client, renderer, adapter),
    ).resolves.toBe('surfaced-uncommitted');
    expect(client.commit).toHaveBeenCalledExactlyOnceWith(RESERVATION);
    expect(client.release).not.toHaveBeenCalled();
  });

  it('uses the byte budget and excludes unsupported posts before the lease is taken', async () => {
    // Each accented block is two UTF-8 bytes. Together with the joiner they need five.
    const { client, renderer, adapter } = setup([
      event('post', 'message', POST_MONITOR_ID),
      event('one', 'é'),
      event('two', 'é'),
    ]);
    adapter.capabilities.acceptsDirectPosts = false;
    adapter.capabilities.contentLimit.max = 4;

    await expect(
      runDeliveryCycle(SESSION, LIFECYCLE, client, renderer, adapter),
    ).resolves.toBe('surfaced');
    expect(client.reserve).toHaveBeenCalledExactlyOnceWith(
      {
        sessionId: SESSION,
        lifecycle: LIFECYCLE,
        includeDirectPosts: false,
      },
      { eventIds: ['one'], expectedReminder: null, maxEvents: undefined },
    );
    expect(adapter.surface).toHaveBeenCalledExactlyOnceWith({ content: 'é' });
    expect(client.preparePosts).not.toHaveBeenCalled();
  });

  it('leaves unsupported lifecycles to other routes without previewing or reserving', async () => {
    const { client, renderer, adapter } = setup([event('one', 'update')]);

    await expect(
      runDeliveryCycle(SESSION, 'turn-idle', client, renderer, adapter),
    ).resolves.toBe('idle');
    expect(client.previewEvents).not.toHaveBeenCalled();
    expect(client.previewDelivery).not.toHaveBeenCalled();
    expect(client.reserve).not.toHaveBeenCalled();
    expect(adapter.surface).not.toHaveBeenCalled();
  });

  it('releases a render that would exceed the budget before consuming any post offer', async () => {
    const { client, renderer, adapter } = setup([
      event('post', 'message', POST_MONITOR_ID),
    ]);
    renderer.render = () => ({
      payload: { content: 'é'.repeat(11) },
      presentedCount: 1,
    });

    await expect(
      runDeliveryCycle(SESSION, LIFECYCLE, client, renderer, adapter),
    ).rejects.toThrow('Rendered delivery did not fit its reservation');
    expect(client.release).toHaveBeenCalledExactlyOnceWith(RESERVATION);
    expect(client.preparePosts).not.toHaveBeenCalled();
    expect(adapter.surface).not.toHaveBeenCalled();
    expect(client.commit).not.toHaveBeenCalled();
  });
});
