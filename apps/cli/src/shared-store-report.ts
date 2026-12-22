/**
 * Events recorded for a directory before it was enabled stay in the shared
 * store; `init` says so and how to read them (002 §12, 005 §2). Nothing is
 * migrated.
 */
import { existsSync } from 'node:fs';
import { shellArg } from '@agentmonitors/core';
import { resolveSocketPath } from './daemon-ipc.js';
import { resolveDbPath } from './db-path.js';
import { createRuntime } from './runtime.js';
import { resolveWorkspaceDbPath } from './workspace-db-path.js';

/** Sessions to print a command for; `session list` shows the rest. */
const MAX_SESSIONS = 3;

/** Lines to print, empty when the shared store holds nothing for `workspace`. @internal */
export function describeSharedStoreEvents(workspace: string): string[] {
  const shared = resolveDbPath();
  // With AGENTMONITORS_DB set, or a `db:` pointing at it, nothing is split.
  if (resolveWorkspaceDbPath(workspace) === shared || !existsSync(shared)) {
    return [];
  }
  try {
    const runtime = createRuntime(shared, undefined, undefined, workspace);
    const count = runtime
      .listEvents({ workspacePath: workspace })
      .filter((event) => event.workspacePath === workspace).length;
    if (count === 0) return [];
    const sessions = runtime
      .listSessions()
      .filter(
        (session) =>
          session.workspacePath === workspace &&
          runtime.listEvents({ sessionId: session.id }).length > 0,
      )
      .slice(0, MAX_SESSIONS);
    const prefix = `AGENTMONITORS_DB=${shellArg(shared)} agentmonitors`;
    // Without `--socket`, an enabled project's command would ask the project's
    // daemon, which reads the project's own store.
    const scope = `--socket ${shellArg(resolveSocketPath())} --workspace ${shellArg(workspace)}`;
    return [
      `Note: ${String(count)} event(s) recorded for this directory before it was enabled are in the shared store (${shared}).`,
      'This project now uses its own store, so they are not listed here. They are not migrated; read them with:',
      ...(sessions.length > 0
        ? sessions.map(
            (session) =>
              `  ${prefix} events list --session ${shellArg(session.id)} ${scope}`,
          )
        : [`  ${prefix} monitor history ${scope}`]),
    ];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [
      `Note: could not check the shared store (${shared}) for earlier events: ${message}`,
    ];
  }
}
