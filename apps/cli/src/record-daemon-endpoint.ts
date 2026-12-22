/** Persists a hand-started daemon's endpoint where the hook commands look for it. */
import path from 'node:path';
import { readLocalState, writeLocalState } from './local-state.js';

/**
 * Record `socket` (and `db`) in an enabled workspace's
 * `.claude/agentmonitors.local.md`, as `session start` does, so that
 * `hook deliver` can reach a daemon started with `daemon run --detach`.
 *
 * An already recorded socket is never replaced: a second daemon on another
 * `--socket` must not redirect the workspace's hooks. A database chosen by
 * `AGENTMONITORS_DB` is a per-process override and is not recorded.
 *
 * @returns whether the file now newly records the socket.
 * @internal
 */
export function recordDetachedDaemonEndpoint(
  workspacePath: string,
  socket: string,
  db: string,
): boolean {
  const state = readLocalState(workspacePath);
  if (!state.enabled || state.socket) return false;
  const { lastBootFailureAt: _staleBootFailure, ...cleared } = state;
  const recordedDb =
    state.db ?? (process.env['AGENTMONITORS_DB'] ? undefined : db);
  try {
    writeLocalState(workspacePath, {
      ...cleared,
      socket: path.resolve(socket),
      ...(recordedDb ? { db: recordedDb } : {}),
    });
  } catch (error) {
    // The daemon is up; only hook discovery is missing.
    console.error(
      `AgentMon: could not record the daemon socket in .claude/agentmonitors.local.md (${error instanceof Error ? error.message : String(error)}); pass --socket ${path.resolve(socket)} to hooks.`,
    );
    return false;
  }
  return true;
}
