/** Shared startup settings for session registration and delivery recovery. */
import path from 'node:path';
import { hookDeadlineSignal } from './codex-hook-deadline.js';
import {
  daemonAvailable,
  resolveSocketPath,
  waitForDaemonAvailable,
} from './daemon-ipc.js';
import { spawnDetachedDaemon } from './detached-spawn.js';
import { MAX_TIMER_DELAY_MS, parseIntegerOption } from './integer-option.js';
import { readLocalState, type LocalState } from './local-state.js';
import { workspacePaths } from './workspace-paths.js';

/** Readiness window shared by SessionStart and delivery recovery. @internal */
export const WORKSPACE_BOOT_TIMEOUT_MS = 8_000;

/** Use the same socket and database for every lazy boot in the workspace. @internal */
export function workspaceDaemonBinding(
  workspacePath: string,
  state: LocalState,
) {
  const paths = workspacePaths(workspacePath);
  return {
    workspacePath,
    socket: resolveSocketPath(state.socket ?? paths.socket),
    db: state.db ?? paths.db,
  };
}

/** Spawn with the daemon's existing socket admission and workspace policy. @internal */
export function startWorkspaceDaemon(
  binding: ReturnType<typeof workspaceDaemonBinding>,
  state: LocalState,
  diagnostic: (message: string) => void,
): void {
  const reap = state.reapAfterMs;
  const validReap =
    reap !== undefined &&
    parseIntegerOption('--reap-after-ms', String(reap), {
      min: 0,
      max: MAX_TIMER_DELAY_MS,
    }).ok;
  if (reap !== undefined && !validReap) {
    diagnostic(
      `AgentMon: ignoring persisted reap-after-ms ${String(reap)}; daemon will use its default.`,
    );
  }
  spawnDetachedDaemon({
    ...binding,
    monitorsDir: path.join(binding.workspacePath, '.claude', 'monitors'),
    pollMs: 1_000,
    ...(validReap ? { reapAfterMs: reap } : {}),
    onSpawnError: (error) => {
      diagnostic(`Failed to spawn daemon: ${error.message}`);
    },
  });
}

/**
 * Recover only the enabled workspace's own daemon. An explicit alternate
 * socket is a connection override and cannot move the workspace's daemon.
 * A foreground Codex hook kicks off recovery and leaves readiness to a later
 * hook so bootstrap never spends its existing two-second delivery budget.
 * @internal
 */
export async function recoverWorkspaceDaemon(
  workspacePath: string,
  socket: string,
  diagnostic: (message: string) => void,
  shouldContinue: () => boolean = () => true,
): Promise<boolean> {
  try {
    const state = readLocalState(workspacePath);
    if (!state.enabled || hookDeadlineSignal()?.aborted || !shouldContinue())
      return false;
    const binding = workspaceDaemonBinding(workspacePath, state);
    if (path.resolve(binding.socket) !== path.resolve(socket)) return false;
    // A sibling transport or SessionStart may have won admission already.
    if (await daemonAvailable(socket)) return true;
    if (hookDeadlineSignal()?.aborted || !shouldContinue()) return false;
    startWorkspaceDaemon(binding, state, diagnostic);
    if (hookDeadlineSignal()) return false;
    return await waitForDaemonAvailable(
      socket,
      WORKSPACE_BOOT_TIMEOUT_MS,
      undefined,
      shouldContinue,
    );
  } catch (error) {
    diagnostic(
      `AgentMon: could not start the workspace daemon: ${String(error)}`,
    );
    return false;
  }
}
