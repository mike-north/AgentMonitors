/** Failed rendering must release a known reservation for a later delivery. */
import { expect, it, vi } from 'vitest';

vi.mock('../runtime-client.js', () => ({
  claimDeliveryClient: vi.fn(),
  commitDeliveryClient: vi.fn(),
  diagnoseHookDeliveryClient: vi.fn(),
  listSessionsClient: vi.fn(),
  preparePostDeliveryClient: vi.fn(),
  previewCoalescedReminderClient: vi.fn(),
  previewSettledHighDeliveryClient: vi.fn().mockResolvedValue([]),
  releaseDeliveryClient: vi.fn().mockResolvedValue(undefined),
  reserveDeliveryClient: vi.fn().mockResolvedValue({
    reservationId: 'reserved',
    claim: {
      sessionId: 's',
      mode: 'recap',
      urgency: 'normal',
      lifecycle: 'post-compact',
      message: 'work',
      unreadCounts: { low: 0, normal: 1, high: 0, total: 1 },
      events: [],
    },
  }),
}));
vi.mock('../hook-deliver-render.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hook-deliver-render.js')>()),
  resolveHookClaimFit: vi.fn(() => {
    throw new Error('fit failed');
  }),
  renderHookDeliveryWithCoverage: vi.fn(() => {
    throw new Error('render failed');
  }),
}));

import {
  releaseDeliveryClient,
  reserveDeliveryClient,
  previewSettledHighDeliveryClient,
  previewCoalescedReminderClient,
} from '../runtime-client.js';
import { reserveRenderAndCommitHookDelivery } from './hook.js';
import { runCodexHook } from '../codex-hook-deadline.js';

it('releases after rendering throws before a delivery can be written', async () => {
  await expect(
    reserveRenderAndCommitHookDelivery(
      's',
      'post-compact',
      '/socket',
      'SessionStart',
    ),
  ).rejects.toThrow('render failed');
  expect(releaseDeliveryClient).toHaveBeenCalledWith('reserved', '/socket');
});

it('bounds a release that never replies after rendering fails', async () => {
  vi.mocked(releaseDeliveryClient).mockClear();
  vi.mocked(releaseDeliveryClient).mockReturnValueOnce(
    new Promise<void>(() => {
      /* The daemon never replies. */
    }),
  );
  const started = Date.now();
  const result = await runCodexHook(
    () =>
      reserveRenderAndCommitHookDelivery(
        's',
        'post-compact',
        '/socket',
        'SessionStart',
      ),
    100,
  );
  expect(result).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(1000);
  expect(releaseDeliveryClient).toHaveBeenCalledWith('reserved', '/socket');
});

it('releases after post-reservation sizing fails', async () => {
  vi.mocked(releaseDeliveryClient).mockClear();
  vi.mocked(previewSettledHighDeliveryClient).mockResolvedValue([]);
  vi.mocked(previewCoalescedReminderClient).mockResolvedValue(undefined);
  vi.mocked(reserveDeliveryClient).mockResolvedValueOnce({
    reservationId: 'fit-reserved',
    claim: {
      sessionId: 's',
      mode: 'delivery',
      urgency: 'high',
      lifecycle: 'turn-interruptible',
      message: 'work',
      unreadCounts: { low: 0, normal: 0, high: 1, total: 1 },
      events: [
        {
          eventId: 'e',
          monitorId: 'm',
          title: 't',
          summary: 's',
          urgency: 'high',
          createdAt: new Date().toISOString(),
        },
      ],
    },
  });
  await expect(
    reserveRenderAndCommitHookDelivery(
      's',
      'turn-interruptible',
      '/socket',
      'UserPromptSubmit',
    ),
  ).rejects.toThrow('fit failed');
  expect(releaseDeliveryClient).toHaveBeenCalledWith('fit-reserved', '/socket');
});
