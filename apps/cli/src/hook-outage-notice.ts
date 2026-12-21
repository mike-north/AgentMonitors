/**
 * Outage notices reach the agent once per outage and session (002 §10.8, issue
 * #536). Each hook is a fresh process, so the record of what a session was
 * already told lives in a private file beside the daemon socket and is cleared
 * as soon as the daemon answers a hook again.
 */
import { readFileSync, rmSync } from 'node:fs';
import { writePrivateFileAtomic } from '@agentmonitors/core';
import { z } from 'zod';
import type { DaemonStartReason } from './daemon-start.js';

const noticedSchema = z.object({
  version: z.literal(1),
  sessions: z.record(z.string(), z.string()),
});

function noticePath(socket: string): string {
  return `${socket}.noticed.json`;
}

function readNoticed(socket: string): Record<string, string> {
  try {
    const text = readFileSync(noticePath(socket), 'utf8');
    return noticedSchema.parse(JSON.parse(text)).sessions;
  } catch {
    return {};
  }
}

/**
 * The outage's identity. A refusal and an incompatible daemon persist until a
 * person acts, so their identity is the exact notice; the transient states
 * identify by state alone, so a changed state is announced and a repeat is not.
 */
function outageKey(reason: DaemonStartReason, notice: string): string {
  return reason === 'refused' ? `refused:${notice}` : reason;
}

/**
 * True when this session has not yet been told about this outage. Records the
 * notice, so a later hook of the same outage returns false.
 * @internal
 */
export function claimOutageNotice(
  socket: string,
  hostSessionId: string,
  reason: DaemonStartReason,
  notice: string,
): boolean {
  const key = outageKey(reason, notice);
  const sessions = readNoticed(socket);
  if (sessions[hostSessionId] === key) return false;
  try {
    writePrivateFileAtomic(
      noticePath(socket),
      `${JSON.stringify({ version: 1, sessions: { ...sessions, [hostSessionId]: key } })}\n`,
    );
  } catch {
    // An unwritable record repeats the notice rather than hiding the outage.
  }
  return true;
}

/** The daemon answers again: the next outage is announced afresh. @internal */
export function clearOutageNotice(socket: string, hostSessionId: string): void {
  const sessions = readNoticed(socket);
  if (!(hostSessionId in sessions)) return;
  const { [hostSessionId]: _cleared, ...rest } = sessions;
  try {
    if (Object.keys(rest).length === 0)
      rmSync(noticePath(socket), { force: true });
    else
      writePrivateFileAtomic(
        noticePath(socket),
        `${JSON.stringify({ version: 1, sessions: rest })}\n`,
      );
  } catch {
    /* A stale marker only delays one notice. */
  }
}
