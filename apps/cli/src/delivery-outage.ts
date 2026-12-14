/** Delivery status and deduplication across processes and transports. */
import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDir,
  readProcessStartIdentity,
  shellSingleQuote,
} from '@agentmonitors/core';
import { z } from 'zod';
import {
  acquireStartupLock,
  DaemonConnectionError,
  daemonProcessAlive,
  releaseStartupLock,
} from './daemon-ipc.js';
import {
  readWorkspaceRecord,
  readWorkspaceSession,
  type WorkspaceSession,
  workspaceRecordPath,
  writeWorkspaceRecord,
} from './workspace-daemon-record.js';
import { readLocalState } from './local-state.js';
import {
  isDefaultWorkspaceBinding,
  workspaceDaemonBinding,
} from './workspace-daemon-boot.js';
import { resolvePathIdentity } from './workspace-paths.js';

/** Shared status content for the hook and channel. @internal */
export const DELIVERY_OUTAGE_MESSAGE =
  'Monitor delivery is unavailable. Run `agentmonitors doctor` in this workspace to check the daemon, then restart the session.';

/** Render the explicit restart command using the last serving reply when available. */
export function deliveryOutageMessage(
  workspace: string,
  socket: string,
  request: WorkspaceSession & { overridden?: boolean },
): string {
  const state = readLocalState(workspace);
  const binding = workspaceDaemonBinding(workspace, state);
  const session = readWorkspaceSession(workspace, request);
  const endpoint = session?.socket === socket ? session.endpoint : undefined;
  if (
    !request.overridden &&
    !session?.overridden &&
    socket === binding.socket &&
    isDefaultWorkspaceBinding(binding) &&
    (!endpoint || endpoint.defaultDatabase)
  )
    return DELIVERY_OUTAGE_MESSAGE;

  const quote = shellSingleQuote;
  const db = endpoint?.db ?? process.env['AGENTMONITORS_DB'] ?? state.db;
  const inCwd =
    !path.isAbsolute(socket) ||
    (db !== undefined && db !== ':memory:' && !path.isAbsolute(db))
      ? `cd ${quote(process.cwd())} && `
      : '';
  const database = db === undefined ? '' : `AGENTMONITORS_DB=${quote(db)} `;
  const monitors =
    endpoint?.monitorsDir ??
    path.join(binding.workspacePath, '.claude', 'monitors');
  const doctor = `${inCwd}${database}agentmonitors doctor --workspace ${quote(binding.workspacePath)} --socket ${quote(socket)} --dir ${quote(monitors)}`;
  if (db === undefined && session && !endpoint) {
    return `Monitor delivery is unavailable. Run \`${doctor}\`, then restart the session with the original daemon launch settings.`;
  }
  const restart = `${inCwd}${database}agentmonitors daemon run --detach --workspace ${quote(binding.workspacePath)} --socket ${quote(socket)} ${quote(monitors)}`;
  return `Monitor delivery is unavailable. Run \`${doctor}\`, then run \`${restart}\` and restart the session.`;
}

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
  // Normalize only the marker key. IPC keeps the original socket spelling.
  const endpoint = path.join(
    resolvePathIdentity(path.dirname(socketPath)),
    path.basename(socketPath),
  );
  const key = createHash('sha256')
    .update(JSON.stringify([endpoint, host, hostSessionId]))
    .digest('hex');
  const file = workspaceRecordPath(
    workspacePath,
    `delivery-outages/${key}.json`,
  );
  const claim = z.discriminatedUnion('status', [
    z.object({
      nonce: z.string(),
      status: z.literal('pending'),
      pid: z.number(),
      start: z.string(),
    }),
    z.object({ nonce: z.string(), status: z.literal('confirmed') }),
  ]);
  const read = () => readWorkspaceRecord(file, claim);
  const observed = read()?.nonce;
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
        if (read()?.nonce === nonce) rmSync(file, { force: true });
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
            const previous = read();
            if (
              previous?.status === 'confirmed' ||
              (previous?.status === 'pending' &&
                daemonProcessAlive(previous.pid, previous.start))
            )
              return false;
            const start = readProcessStartIdentity(process.pid);
            if (start)
              writeWorkspaceRecord(file, {
                nonce,
                status: 'pending',
                pid: process.pid,
                start,
              });
            return true;
          })
        )
          return;
      } catch {
        // Keep the advisory available if local storage fails.
      }
      try {
        if (!(await write())) {
          clear(nonce);
          return;
        }
      } catch (error) {
        clear(nonce);
        throw error;
      }
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (
            locked(() => {
              if (read()?.nonce === nonce)
                writeWorkspaceRecord(file, { nonce, status: 'confirmed' });
              return true;
            })
          )
            break;
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
      } catch {
        // Confirmation is best effort when coordination storage is unavailable.
      }
    },
  };
}
