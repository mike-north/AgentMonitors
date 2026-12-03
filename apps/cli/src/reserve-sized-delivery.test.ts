import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeliveryEventSummary,
  DeliveryReservation,
} from '@agentmonitors/core';
import { runCodexHook } from './codex-hook-deadline.js';
import { reserveSizedDelivery } from './reserve-sized-delivery.js';
import {
  previewCoalescedReminderClient,
  previewSettledHighDeliveryClient,
  releaseDeliveryClient,
  reserveDeliveryClient,
} from './runtime-client.js';

vi.mock('./runtime-client.js', () => ({
  previewCoalescedReminderClient: vi.fn(),
  previewSettledHighDeliveryClient: vi.fn(),
  releaseDeliveryClient: vi.fn(),
  reserveDeliveryClient: vi.fn(),
}));

const previewReminder = vi.mocked(previewCoalescedReminderClient);
const preview = vi.mocked(previewSettledHighDeliveryClient);
const release = vi.mocked(releaseDeliveryClient);
const reserve = vi.mocked(reserveDeliveryClient);

const sessionId = 'session-1';
const socketPath = '/sock';
const cap = 100;
const events: DeliveryEventSummary[] = ['a', 'b', 'c'].map((eventId) => ({
  eventId,
  workspacePath: eventId === 'c' ? null : '/workspace',
  monitorId: 'monitor-1',
  title: 'Monitor update',
  summary: 'Monitor update',
  urgency: 'high',
  createdAt: '2026-01-01T00:00:00.000Z',
}));

function reservation(
  reservationId: string,
  reservedEvents: DeliveryEventSummary[],
): DeliveryReservation {
  return {
    reservationId,
    claim: {
      sessionId,
      lifecycle: 'turn-interruptible',
      mode: 'delivery',
      urgency: 'high',
      message: 'Monitor update',
      unreadCounts: { low: 0, normal: 0, high: 3, total: 3 },
      events: reservedEvents,
    },
  };
}

describe('reserveSizedDelivery', () => {
  const pack = vi.fn<(events: DeliveryEventSummary[], cap: number) => number>();
  const fit =
    vi.fn<
      (
        events: DeliveryEventSummary[],
        moreDeferred: boolean,
        cap: number,
      ) => { fits: boolean; includedCount: number }
    >();
  const sizing = { cap, renderReminderFooter: () => '', pack, fit };

  beforeEach(() => {
    vi.resetAllMocks();
    preview.mockResolvedValue(events);
    release.mockResolvedValue(undefined);
    pack.mockImplementation((candidateEvents) => candidateEvents.length);
    fit.mockImplementation((reservedEvents) => ({
      fits: true,
      includedCount: reservedEvents.length,
    }));
  });

  it('releases a sized reservation received after the hook deadline', async () => {
    let now = 0;
    reserve.mockImplementationOnce(async () => {
      now = 95;
      return reservation('late', []);
    });

    const result = await runCodexHook(
      () => reserveSizedDelivery(sessionId, socketPath, sizing),
      100,
      () => now,
    );

    expect(result).toBeUndefined();
    expect(release.mock.calls).toEqual([['late', socketPath]]);
    expect(fit).not.toHaveBeenCalled();
  });

  it('releases a known reservation once when the hook deadline expires during the recheck', async () => {
    const first = events.slice(0, 1);
    let now = 0;
    preview.mockResolvedValueOnce(first).mockImplementationOnce(() => {
      now = 95;
      return new Promise<DeliveryEventSummary[]>(() => {
        /* The recheck never replies. */
      });
    });
    reserve.mockResolvedValueOnce(reservation('recheck', first));

    const result = await runCodexHook(
      () => reserveSizedDelivery(sessionId, socketPath, sizing),
      100,
      () => now,
    );

    expect(result).toBeUndefined();
    expect(preview).toHaveBeenCalledTimes(2);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(release.mock.calls).toEqual([['recheck', socketPath]]);
  });

  it('releases before propagating a caller fit failure', async () => {
    const failure = new Error('Fit could not be calculated');
    reserve.mockResolvedValueOnce(reservation('failed-fit', events));
    fit.mockImplementationOnce(() => {
      throw failure;
    });

    await expect(
      reserveSizedDelivery(sessionId, socketPath, sizing),
    ).rejects.toBe(failure);
    expect(release.mock.calls).toEqual([['failed-fit', socketPath]]);
    expect(reserve).toHaveBeenCalledTimes(1);
  });

  it('tightens the next reservation cap to the measured fit', async () => {
    const second = reservation('second', events.slice(0, 2));
    reserve
      .mockResolvedValueOnce(reservation('oversized', events))
      .mockResolvedValueOnce(second);
    fit.mockReturnValueOnce({ fits: false, includedCount: 2 });

    await expect(
      reserveSizedDelivery(sessionId, socketPath, sizing),
    ).resolves.toEqual({
      reservation: second,
      release: expect.any(Function),
      untrack: expect.any(Function),
      moreDeferred: true,
      previewCount: 3,
      deferredWorkspaces: [null],
    });
    expect(reserve.mock.calls.map((call) => call[3])).toEqual([3, 2]);
    expect(release.mock.calls).toEqual([['oversized', socketPath]]);
  });

  it('checks fit with deferral when another event settles after the sizing preview', async () => {
    const first = events.slice(0, 1);
    const reserved = reservation('first', first);
    reserved.claim.coalescedReminder = 'Live footer';
    const previewFooter = '\n\nPreview footer. Review the preview.';
    const liveFooter = '\n\nLive footer. Review and acknowledge the updates.';
    const renderReminderFooter = vi
      .fn()
      .mockReturnValueOnce(previewFooter)
      .mockReturnValueOnce(liveFooter);
    previewReminder.mockResolvedValueOnce('Preview footer');
    preview.mockResolvedValueOnce(first).mockResolvedValueOnce(events);
    reserve.mockResolvedValueOnce(reserved);

    await expect(
      reserveSizedDelivery(sessionId, socketPath, {
        ...sizing,
        renderReminderFooter,
      }),
    ).resolves.toEqual({
      reservation: reserved,
      release: expect.any(Function),
      untrack: expect.any(Function),
      moreDeferred: true,
      previewCount: 1,
      deferredWorkspaces: ['/workspace', null],
    });
    expect(renderReminderFooter.mock.calls).toEqual([
      ['Preview footer', sessionId, socketPath],
      ['Live footer', sessionId, socketPath],
    ]);
    expect(pack.mock.calls).toEqual([[first, cap - previewFooter.length]]);
    const claimCap = cap - liveFooter.length;
    expect(fit.mock.calls).toEqual([[first, true, claimCap]]);
    expect(release).not.toHaveBeenCalled();
  });

  it('accepts an eventless reminder and clears the preview deferral', async () => {
    const reminder = reservation('reminder', []);
    reminder.claim.urgency = 'normal';
    reminder.claim.message = 'There are pending monitor updates.';
    reminder.claim.unreadCounts = { low: 0, normal: 1, high: 0, total: 1 };
    preview.mockResolvedValueOnce(events).mockResolvedValueOnce([]);
    pack.mockReturnValueOnce(1);
    reserve.mockResolvedValueOnce(reminder);

    await expect(
      reserveSizedDelivery(sessionId, socketPath, sizing),
    ).resolves.toEqual({
      reservation: reminder,
      release: expect.any(Function),
      untrack: expect.any(Function),
      moreDeferred: false,
      previewCount: 3,
      deferredWorkspaces: [],
    });
    expect(preview).toHaveBeenCalledTimes(2);
    expect(fit).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('gives up after three mismatches and forces a one-event cap on the last attempt', async () => {
    const pair = events.slice(0, 2);
    reserve
      .mockResolvedValueOnce(reservation('first', events))
      .mockResolvedValueOnce(reservation('second', pair))
      .mockResolvedValueOnce(reservation('third', events.slice(0, 1)));
    fit
      .mockReturnValueOnce({ fits: false, includedCount: 2 })
      .mockReturnValue({ fits: false, includedCount: 0 });

    await expect(
      reserveSizedDelivery(sessionId, socketPath, sizing),
    ).resolves.toBeNull();
    expect(reserve.mock.calls.map((call) => call[3])).toEqual([3, 2, 1]);
    expect(release.mock.calls).toEqual([
      ['first', socketPath],
      ['second', socketPath],
      ['third', socketPath],
    ]);
  });
});
