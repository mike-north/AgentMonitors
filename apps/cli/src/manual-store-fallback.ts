/**
 * The no-daemon path for manual session and event commands (issue #802).
 *
 * `session open|list|close` and `events list|ack` go to the workspace's live
 * daemon when one is reachable. When no daemon accepted the connection, they
 * run the same core method against the workspace's persisted store instead, so
 * a headless consumer (a timer that runs `daemon once`, then lists, acts on and
 * acknowledges unread events) needs no resident process. Once a daemon has the
 * request, a missing reply is rethrown unchanged: the daemon may already have
 * applied it, so the store is never written from here (the same rule as
 * `monitor retry`, 005).
 *
 * Two further guards keep the store path from acting behind a live daemon or
 * on the wrong workspace:
 *
 * - A socket named explicitly (`--socket` or `AGENTMONITORS_SOCKET`) without
 *   `--workspace` says which daemon the caller meant, not which store; with
 *   that daemon down the command keeps the no-daemon diagnostic.
 * - When the contacted socket is not the workspace's own, the workspace's own
 *   socket is probed first, and a daemon answering there refuses the store
 *   path. That does not apply when `AGENTMONITORS_DB` names the shared store
 *   and an enabled workspace's daemon has a store of its own: nothing is behind
 *   that daemon (the command `init` prints for events recorded before).
 *
 * Neither guard can see a daemon bound to some other socket over the same
 * database, nor one that starts between the probe and the write. So the
 * one write whose safety depends on a daemon's memory, a bare `events ack`
 * (which skips rows leased by in-flight delivery reservations, issue #300),
 * is refused on the store path by its caller.
 */
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentMonitorRuntime } from '@agentmonitors/core';
import {
  DaemonConnectionError,
  daemonAvailable,
  resolveSocketPath,
} from './daemon-ipc.js';
import { readLocalState } from './local-state.js';
import { createRuntime } from './runtime.js';
import { resolveWorkspaceDbPath } from './workspace-db-path.js';
import { resolvePathIdentity, workspacePaths } from './workspace-paths.js';

/** Where a manual command was answered: the live daemon, or the store directly. @internal */
export type ManualCommandVia = 'daemon' | 'in-process';

/**
 * Printed on stderr whenever the store answered, so stdout stays exactly the
 * command's output (`--format json` / `--format id` remain parseable).
 * @internal
 */
export const IN_PROCESS_STORE_NOTICE =
  'No daemon running — used the persisted store for this workspace directly.';

/** Printed on stderr instead, when there is no store to read. @internal */
export const NO_STORE_NOTICE =
  'No daemon running — this workspace has no persisted store yet.';

/**
 * The store path was refused because a daemon answers for the workspace. A
 * transport-level diagnostic: reported on stderr as text even with
 * `--format json`, like every other manual-command transport failure (005 §17).
 * @internal
 */
export class StoreFallbackRefusedError extends Error {
  override readonly name = 'StoreFallbackRefusedError';
}

/** Which workspace's store a fallback may use, and how the caller chose it. @internal */
export interface StoreFallbackTarget {
  /** Absolute workspace path whose persisted store answers with no daemon. */
  readonly workspacePath: string;
  /** Whether the caller passed `--workspace` rather than taking the default. */
  readonly explicitWorkspace: boolean;
  /** The `--socket` flag, when given. */
  readonly explicitSocket?: string | undefined;
}

/** The workspace's own daemon socket, as `daemon run` binds it by default. */
function workspaceOwnSocket(workspacePath: string): string {
  const state = readLocalState(workspacePath);
  return state.enabled
    ? resolveSocketPath(state.socket ?? workspacePaths(workspacePath).socket)
    : resolveSocketPath();
}

/** Whether the caller reads the shared store, not the enabled workspace's own. */
function readsSharedStoreBesideOwn(workspacePath: string): boolean {
  const override = process.env['AGENTMONITORS_DB'];
  const state = readLocalState(workspacePath);
  if (!override || !state.enabled) return false;
  const shared = path.join(
    os.homedir(),
    '.local',
    'share',
    'agentmonitors',
    'inbox.db',
  );
  return (
    resolvePathIdentity(override) === resolvePathIdentity(shared) &&
    resolvePathIdentity(state.db ?? workspacePaths(workspacePath).db) !==
      resolvePathIdentity(shared)
  );
}

/**
 * Run `viaDaemon`; if no daemon accepted the connection, run `inProcess`
 * against the workspace's persisted store and announce that on stderr.
 * Every other error (a daemon's refusal, or a request a daemon received but
 * never answered) propagates for the caller's existing reporting, as does the
 * connection error itself when a guard above refuses the store path.
 *
 * A read that passes `withoutStore` answers with it when the workspace has no
 * database file yet, so that reading never creates one.
 * @internal
 */
export async function withInProcessStoreFallback<T>(
  target: StoreFallbackTarget,
  viaDaemon: () => Promise<T>,
  inProcess: (runtime: AgentMonitorRuntime) => T,
  withoutStore?: () => T,
): Promise<{ result: T; via: ManualCommandVia }> {
  try {
    return { result: await viaDaemon(), via: 'daemon' };
  } catch (error) {
    if (!(error instanceof DaemonConnectionError) || error.requestSent) {
      throw error;
    }
    // Truthiness, as `resolveManualDaemonSocketPath` reads the variable.
    const socketNamed =
      target.explicitSocket !== undefined ||
      Boolean(process.env['AGENTMONITORS_SOCKET']);
    if (socketNamed && !target.explicitWorkspace) throw error;
    const ownSocket = workspaceOwnSocket(target.workspacePath);
    if (
      error.socketPath !== ownSocket &&
      !readsSharedStoreBesideOwn(target.workspacePath) &&
      (await daemonAvailable(ownSocket))
    ) {
      throw new StoreFallbackRefusedError(
        `No daemon answered at ${error.socketPath ?? 'the requested socket'}, but a daemon is running for workspace ${target.workspacePath} at ${ownSocket}. Not using the persisted store behind it; run the command against that daemon (omit --socket).`,
        { cause: error },
      );
    }
  }
  const dbPath = resolveWorkspaceDbPath(
    target.workspacePath,
    readLocalState(target.workspacePath),
  );
  if (withoutStore && dbPath !== ':memory:' && !existsSync(dbPath)) {
    console.error(NO_STORE_NOTICE);
    return { result: withoutStore(), via: 'in-process' };
  }
  const runtime = createRuntime(
    dbPath,
    undefined,
    undefined,
    target.workspacePath,
  );
  // Announced first, so an error the store reports is read in that context.
  console.error(IN_PROCESS_STORE_NOTICE);
  return { result: inProcess(runtime), via: 'in-process' };
}
