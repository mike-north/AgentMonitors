/** Resolve only sockets explicitly configured for hook delivery, preserving workspace isolation. */
import { resolveSocketPath } from './daemon-ipc.js';
import type { LocalState } from './local-state.js';

/** The hook flag takes precedence over the persisted socket; no global fallback is allowed. */
export function resolveHookSocket(
  state: LocalState,
  override?: string,
): string | undefined {
  const socket = override ?? state.socket;
  return socket
    ? resolveSocketPath(socket, { explicit: override !== undefined })
    : undefined;
}
