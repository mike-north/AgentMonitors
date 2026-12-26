/** Persists a hand-started daemon's endpoint where the hook commands look for it. */
import path from 'node:path';
import { isTcpPort } from './daemon-ipc.js';
import { readLocalState, writeLocalState } from './local-state.js';
import { workspacePaths } from './workspace-paths.js';

/**
 * Record `socket` (and `db`) in an enabled workspace's
 * `.claude/agentmonitors.local.md`, as `session start` does, so that
 * `hook deliver` can reach a daemon started with `daemon run --detach`.
 *
 * An already recorded socket is never replaced: a second daemon on another
 * `--socket` must not redirect the workspace's hooks. `AGENTMONITORS_SOCKET`
 * and `AGENTMONITORS_DB` are per-process overrides: under either, nothing is
 * recorded, so an override is never pinned for later sessions.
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
  if (process.env['AGENTMONITORS_SOCKET']) return false;
  // A TCP port is not a path and has no file permissions guarding it, so it is
  // never made the workspace's lasting endpoint.
  if (isTcpPort(socket)) return false;
  // The restart command a hook prints sets AGENTMONITORS_DB to the workspace's
  // own database, which overrides nothing.
  const envDb = process.env['AGENTMONITORS_DB'];
  const ownDb = state.db ?? workspacePaths(workspacePath).db;
  if (envDb && path.resolve(envDb) !== path.resolve(ownDb)) return false;
  const { lastBootFailureAt: _staleBootFailure, ...cleared } = state;
  try {
    writeLocalState(workspacePath, {
      ...cleared,
      socket: path.resolve(socket),
      db: state.db ?? db,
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
