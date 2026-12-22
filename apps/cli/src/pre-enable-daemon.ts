/**
 * A daemon started before its workspace was enabled listens on the global
 * socket, where the enabled workspace's commands no longer look (002 §10.3).
 */
import { shellSingleQuote } from '@agentmonitors/core';
import { daemonAvailable, resolveSocketPath } from './daemon-ipc.js';
import { readLocalState } from './local-state.js';
import { daemonStatusClient } from './runtime-client.js';
import { resolvePathIdentity } from './workspace-paths.js';

/** A live daemon for this workspace that its commands no longer reach. @internal */
export interface PreEnableDaemon {
  socketPath: string;
  pid?: number;
}

/**
 * Find a daemon on the global socket that observes this enabled workspace.
 * Returns undefined when the workspace's commands already target that socket.
 * @internal
 */
export async function findPreEnableDaemon(
  workspacePath: string,
  targetSocket?: string,
): Promise<PreEnableDaemon | undefined> {
  if (process.env['AGENTMONITORS_SOCKET']) return undefined;
  const state = readLocalState(workspacePath);
  if (!state.enabled) return undefined;
  const socketPath = resolveSocketPath();
  if (socketPath === targetSocket || socketPath === state.socket) {
    return undefined;
  }
  if (!(await daemonAvailable(socketPath))) return undefined;
  try {
    const status = await daemonStatusClient(socketPath);
    if (
      status.workspacePath === undefined ||
      resolvePathIdentity(status.workspacePath) !==
        resolvePathIdentity(workspacePath)
    ) {
      return undefined;
    }
    return {
      socketPath,
      ...(status.pid === undefined ? {} : { pid: status.pid }),
    };
  } catch {
    return undefined;
  }
}

/** Name the stray daemon and the exact command that stops it. @internal */
export function describePreEnableDaemon(daemon: PreEnableDaemon): string {
  const pid = daemon.pid === undefined ? '' : ` (pid ${String(daemon.pid)})`;
  return (
    `Warning: a daemon${pid} started before this workspace was enabled is still running for it at ${daemon.socketPath}. ` +
    `Stop it with: agentmonitors daemon stop --socket ${shellSingleQuote(daemon.socketPath)}`
  );
}
