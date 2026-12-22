/**
 * Hold `session start` until the daemon has recorded each monitor's first
 * baseline, so a change made after it returns is not absorbed into one
 * (002 §2.9). The wait is bounded and best effort: it never fails the hook.
 */
import { callDaemon, DaemonUnsupportedRequestError } from './daemon-ipc.js';

/** The longest `session start` waits for first baselines. @internal */
export const BASELINE_WAIT_MS = 5_000;
const BASELINE_POLL_MS = 150;

/**
 * Wait up to {@link BASELINE_WAIT_MS} for the daemon at `socketPath` to
 * observe every monitor in `workspacePath` once. Returns the stderr notice
 * for monitors that still have no baseline, or `undefined` when there is
 * nothing to say.
 * @internal
 */
export async function waitForBaselines(
  workspacePath: string,
  socketPath: string,
): Promise<string | undefined> {
  const deadline = Date.now() + BASELINE_WAIT_MS;
  let status: { pending: string[]; failed: string[] } | undefined;
  for (;;) {
    try {
      const reply = await callDaemon(
        'baselines.pending',
        { workspacePath },
        {
          socketPath,
          timeoutMs: Math.max(1, Math.min(2_000, deadline - Date.now())),
        },
      );
      if (!reply) return undefined;
      status = reply;
      if (reply.pending.length === 0) break;
    } catch (error) {
      // A daemon from an earlier release cannot say.
      if (error instanceof DaemonUnsupportedRequestError) return undefined;
      // Otherwise it may be busy observing: ask again within the bound.
    }
    if (Date.now() + BASELINE_POLL_MS >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, BASELINE_POLL_MS));
  }
  return describeMissingBaselines(status);
}

function describeMissingBaselines(
  status: { pending: string[]; failed: string[] } | undefined,
): string | undefined {
  const bound = `${String(BASELINE_WAIT_MS / 1000)}s`;
  if (!status) {
    return `AgentMon: baselines may still be being taken: the daemon did not say within ${bound}. A change made before a monitor's baseline is recorded is not reported.`;
  }
  const lines: string[] = [];
  if (status.pending.length > 0) {
    lines.push(
      `AgentMon: still taking baselines after ${bound} for: ${status.pending.join(', ')}. A change made before a baseline is recorded is not reported.`,
    );
  }
  if (status.failed.length > 0) {
    lines.push(
      `AgentMon: no baseline for: ${status.failed.join(', ')} (the first observation failed). Run \`agentmonitors monitor explain <id>\` to see why.`,
    );
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}
