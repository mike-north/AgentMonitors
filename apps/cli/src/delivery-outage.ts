/** Agent-facing delivery status and deduplication across one-shot hook processes. */
import { createHash } from 'node:crypto';
import { mkdirSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDir,
  isErrnoException,
  PRIVATE_DIR_MODE,
} from '@agentmonitors/core';
import { DaemonConnectionError } from './daemon-ipc.js';
import { workspacePaths } from './workspace-paths.js';

/** Shared in-band status; this advisory carries no event or acknowledgment. @internal */
export const DELIVERY_OUTAGE_MESSAGE =
  'Monitor delivery is unavailable. Run `agentmonitors doctor` in this workspace to check the daemon.';

/** Reservation cleanup can attach a second failure to the original IPC error. @internal */
export function isDeliveryConnectionFailure(error: unknown): boolean {
  return (
    error instanceof DaemonConnectionError ||
    (error instanceof AggregateError &&
      error.cause instanceof DaemonConnectionError)
  );
}

/** Each host session and resolved socket observes its own run of failed attempts. @internal */
export function hookDeliveryOutage(
  workspacePath: string,
  socketPath: string,
  host: string,
  hostSessionId: string,
) {
  const dir = path.join(workspacePaths(workspacePath).dir, 'delivery-outages');
  const key = createHash('sha256')
    .update(JSON.stringify([path.resolve(socketPath), host, hostSessionId]))
    .digest('hex');
  const marker = path.join(dir, key);
  const clear = (): void => {
    try {
      rmdirSync(marker);
    } catch {
      // An absent or inaccessible advisory marker does not block delivery.
    }
  };
  return {
    clear,
    /** Claim the advisory atomically even when two hooks fail concurrently. */
    async report(write: () => Promise<void>): Promise<void> {
      try {
        ensurePrivateDir(dir);
        mkdirSync(marker, { mode: PRIVATE_DIR_MODE });
      } catch (error) {
        if (isErrnoException(error) && error.code === 'EEXIST') return;
        // If local deduplication storage is unavailable, try to surface the
        // advisory anyway so a write failure cannot hide the daemon outage.
      }
      try {
        await write();
      } catch (error) {
        clear();
        throw error;
      }
    },
  };
}
