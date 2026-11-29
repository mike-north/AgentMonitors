/** A late reserve reply must not start delivery after the hook deadline. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../runtime-client.js', () => ({
  claimDeliveryClient: vi.fn(),
  commitDeliveryClient: vi.fn(),
  diagnoseHookDeliveryClient: vi.fn(),
  listSessionsClient: vi.fn(),
  preparePostDeliveryClient: vi.fn(),
  previewCoalescedReminderClient: vi.fn(),
  previewSettledHighDeliveryClient: vi.fn(),
  releaseDeliveryClient: vi.fn().mockResolvedValue(undefined),
  reserveDeliveryClient: vi.fn(),
}));

import { runCodexHook } from '../codex-hook-deadline.js';
import {
  releaseDeliveryClient,
  reserveDeliveryClient,
} from '../runtime-client.js';
import { reserveSizedHookDelivery } from './hook.js';

describe('reservation after the deadline', () => {
  it('releases a late reserve reply without surfacing or committing it', async () => {
    let finish:
      | ((value: Awaited<ReturnType<typeof reserveDeliveryClient>>) => void)
      | undefined;
    vi.mocked(reserveDeliveryClient).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    let surfaced = false;
    await runCodexHook(async () => {
      const result = await reserveSizedHookDelivery(
        'session',
        'post-compact',
        '/socket',
      );
      surfaced = result !== null;
    }, 200);
    finish?.({
      reservationId: 'late',
      claim: {
        sessionId: 'session',
        mode: 'delivery',
        urgency: 'high',
        lifecycle: 'post-compact',
        message: 'work',
        unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
        events: [],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(releaseDeliveryClient).toHaveBeenCalledWith('late', '/socket');
    expect(surfaced).toBe(false);
  });
});
