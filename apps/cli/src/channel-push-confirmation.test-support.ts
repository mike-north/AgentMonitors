/**
 * Test doubles for the channel push confirmation seam. They hold host
 * evidence constant so delivery tests exercise reservation, push and commit
 * branching; the transcript reader itself is tested separately.
 */
import { vi } from 'vitest';

import type {
  ChannelPushConfirmer,
  PendingChannelConfirmation,
} from './channel-push-confirmation.js';

/**
 * A pending confirmation that sends once, reports `push-failed` when the send
 * throws, and otherwise reports whether `read` found host evidence.
 * @internal
 */
export function confirmation(
  read: () => Promise<boolean>,
): PendingChannelConfirmation {
  return {
    close: vi.fn(),
    async wait(push) {
      try {
        await push();
      } catch {
        return 'push-failed';
      }
      return (await read()) ? 'confirmed' : 'unconfirmed';
    },
  };
}

/** A host that confirms every push (006 §4.5.2). @internal */
export const confirmingHost: ChannelPushConfirmer = {
  begin: () => confirmation(() => Promise.resolve(true)),
};

/** A host that never confirms: the push resolves, no evidence appears. @internal */
export const unconfirmingHost: ChannelPushConfirmer = {
  begin: () => confirmation(() => Promise.resolve(false)),
};
