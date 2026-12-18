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
 */
import type { AgentMonitorRuntime } from '@agentmonitors/core';
import { DaemonConnectionError } from './daemon-ipc.js';
import { readLocalState } from './local-state.js';
import { createRuntime } from './runtime.js';
import { resolveWorkspaceDbPath } from './workspace-db-path.js';

/** Where a manual command was answered: the live daemon, or the store directly. @internal */
export type ManualCommandVia = 'daemon' | 'in-process';

/**
 * Printed on stderr whenever the store answered, so stdout stays exactly the
 * command's output (`--format json` / `--format id` remain parseable).
 * @internal
 */
export const IN_PROCESS_STORE_NOTICE =
  'No daemon running — used the persisted store for this workspace directly.';

/**
 * Run `viaDaemon`; if no daemon accepted the connection, run `inProcess`
 * against the workspace's persisted store and announce that on stderr.
 * Every other error (a daemon's refusal, or a request a daemon received but
 * never answered) propagates for the caller's existing reporting.
 * @internal
 */
export async function withInProcessStoreFallback<T>(
  workspacePath: string,
  viaDaemon: () => Promise<T>,
  inProcess: (runtime: AgentMonitorRuntime) => T,
): Promise<{ result: T; via: ManualCommandVia }> {
  try {
    return { result: await viaDaemon(), via: 'daemon' };
  } catch (error) {
    if (!(error instanceof DaemonConnectionError) || error.requestSent) {
      throw error;
    }
  }
  const runtime = createRuntime(
    resolveWorkspaceDbPath(workspacePath, readLocalState(workspacePath)),
    undefined,
    undefined,
    workspacePath,
  );
  const result = inProcess(runtime);
  console.error(IN_PROCESS_STORE_NOTICE);
  return { result, via: 'in-process' };
}
