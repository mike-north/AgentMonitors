/** Delivery status and deduplication across processes and transports. */
import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir } from '@agentmonitors/core';
import { z } from 'zod';
import {
  acquireStartupLock,
  DaemonConnectionError,
  releaseStartupLock,
} from './daemon-ipc.js';
import {
  readWorkspaceRecord,
  socketIdentity,
  workspaceRecordPath,
  writeWorkspaceRecord,
} from './workspace-daemon-record.js';

/** Shared status content for the hook and channel. @internal */
export const DELIVERY_OUTAGE_MESSAGE =
  'Monitor delivery is unavailable. Run `agentmonitors doctor` in this workspace to check the daemon.';

/** Include errors wrapped by reservation cleanup. @internal */
export function isDeliveryConnectionFailure(error: unknown): boolean {
  return (
    error instanceof DaemonConnectionError ||
    (error instanceof AggregateError &&
      error.cause instanceof DaemonConnectionError)
  );
}

/** Start an attempt before probing the daemon, so its success can clear only older evidence. @internal */
export function hookDeliveryOutage(
  workspacePath: string,
  socketPath: string,
  host: string,
  hostSessionId: string,
) {
  const key = createHash('sha256')
    .update(JSON.stringify([socketIdentity(socketPath), host, hostSessionId]))
    .digest('hex');
  const file = workspaceRecordPath(
    workspacePath,
    `delivery-outages/${key}.json`,
  );
  const read = () =>
    readWorkspaceRecord(file, z.object({ nonce: z.string() }))?.nonce;
  const observed = read();
  const locked = <T>(action: () => T): T | undefined => {
    ensurePrivateDir(path.dirname(file));
    if (!acquireStartupLock(file)) return undefined;
    try {
      return action();
    } finally {
      releaseStartupLock(file);
    }
  };
  const clear = (nonce: string | undefined): void => {
    if (!nonce) return;
    try {
      locked(() => {
        if (read() === nonce) rmSync(file, { force: true });
      });
    } catch {
      // A marker storage failure cannot block delivery.
    }
  };
  return {
    clear: () => {
      clear(observed);
    },
    async report(write: () => Promise<boolean>): Promise<void> {
      const nonce = randomUUID();
      try {
        if (
          !locked(() => {
            if (read()) return false;
            writeWorkspaceRecord(file, { nonce });
            return true;
          })
        )
          return;
      } catch {
        // Keep the advisory available if local storage fails.
      }
      try {
        if (!(await write())) clear(nonce);
      } catch (error) {
        clear(nonce);
        throw error;
      }
    },
  };
}
