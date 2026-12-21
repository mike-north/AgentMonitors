/**
 * Delivery-hook recovery when no compatible daemon answers (002 §10.8, issue
 * #536). A hook reaches this module only after its single ping failed, so a
 * hook with a reachable daemon does no recovery work.
 */
import { spawn } from 'node:child_process';
import type { DaemonProbe } from './daemon-ipc.js';
import {
  DAEMON_START_WAIT_MS,
  describeIncompatibleDaemon,
  resolveStartTarget,
  START_LAUNCH_ENV,
  startOrJoinDaemon,
  type DaemonStartReason,
} from './daemon-start.js';
import { cliEntry } from './detached-spawn.js';
import type { LocalState } from './local-state.js';

/** Marks the detached child that starts a daemon for a Codex delivery hook. @internal */
export const CODEX_START_BACKGROUND_ENV =
  'AGENTMONITORS_CODEX_START_BACKGROUND';

/** The result of {@link restoreHookDelivery}. @internal */
export type HookRecovery =
  | { restored: true; started: boolean }
  | { restored: false; reason: DaemonStartReason; notice: string };

/** What a delivery hook knows when its ping found no compatible daemon. @internal */
export interface HookRecoveryRequest {
  host: 'claude' | 'codex';
  workspacePath: string;
  state: LocalState;
  socketPath: string;
  socketOverride: string | undefined;
  probe: Exclude<DaemonProbe, { state: 'compatible' }>;
  /** The hook payload, handed to a detached Codex starter. */
  payload: unknown;
  /** This process is the detached Codex starter. */
  background: boolean;
}

function spawnCodexStarter(payload: unknown, launchId: string): void {
  const child = spawn(
    process.execPath,
    [cliEntry(), 'hook', 'deliver', '--host', 'codex'],
    {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: {
        ...process.env,
        [CODEX_START_BACKGROUND_ENV]: '1',
        [START_LAUNCH_ENV]: launchId,
      },
    },
  );
  child.on('error', () => {
    /* The next hook retries within the backoff. */
  });
  child.stdin.on('error', () => {
    /* A failed child may close its input. */
  });
  child.stdin.end(JSON.stringify(payload));
  child.unref();
}

/**
 * Restore delivery through start-or-join, or say exactly why it cannot be
 * restored. Only a workspace on its derived default socket and database is
 * restarted; a custom endpoint gets the command that restarts it.
 * @internal
 */
export async function restoreHookDelivery(
  request: HookRecoveryRequest,
): Promise<HookRecovery> {
  const { probe, socketPath } = request;
  if (probe.state === 'incompatible')
    return {
      restored: false,
      reason: 'refused',
      notice: describeIncompatibleDaemon(socketPath, probe.protocol),
    };
  const target = resolveStartTarget(
    request.workspacePath,
    request.state,
    socketPath,
    'delivery',
    request.socketOverride,
  );
  if ('refused' in target)
    return { restored: false, reason: 'refused', notice: target.refused };
  const result = await startOrJoinDaemon(
    target,
    request.host === 'codex' && !request.background
      ? // The host deadline cannot cover a start; a detached child does it.
        {
          detach: (launchId) => {
            spawnCodexStarter(request.payload, launchId);
          },
        }
      : request.background
        ? {
            joinWaitMs: DAEMON_START_WAIT_MS,
            launchId: process.env[START_LAUNCH_ENV],
          }
        : {},
  );
  if (result.status === 'ready')
    return { restored: true, started: result.started };
  return { restored: false, reason: result.status, notice: result.message };
}
