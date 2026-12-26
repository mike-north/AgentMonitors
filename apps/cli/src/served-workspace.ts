/** Say which workspace a contacted daemon serves (005 §9.3, §9.4, §15). */
import { resolvePathIdentity } from './workspace-paths.js';

/**
 * Whether the daemon's workspace is the caller's. Undefined when the daemon did
 * not report one (it predates the field).
 * @internal
 */
export function servesWorkspace(
  served: string | undefined,
  current: string,
): boolean | undefined {
  return served === undefined
    ? undefined
    : resolvePathIdentity(served) === resolvePathIdentity(current);
}

/** One line naming the daemon's workspace, flagging one that is not `current`. @internal */
export function describeServedWorkspace(
  served: string | undefined,
  current: string,
): string {
  if (served === undefined) {
    return 'Workspace: unknown (this daemon does not report one)';
  }
  return servesWorkspace(served, current)
    ? `Workspace: ${served}`
    : `Workspace: ${served} (not this workspace: ${current})`;
}
