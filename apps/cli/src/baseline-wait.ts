/**
 * Hold `session start` until the daemon has recorded each monitor's first
 * baseline, so a change made after it returns is not absorbed into one
 * (002 §2.10). The wait is bounded and best effort: it never fails the hook.
 */
import {
  callDaemon,
  DaemonConnectionError,
  DaemonTimeoutError,
  DaemonUnsupportedRequestError,
} from './daemon-ipc.js';

/** The longest `session start` waits for first baselines. @internal */
export const BASELINE_WAIT_MS = 5_000;
const BASELINE_POLL_MS = 150;
const NOT_YET = 'Do not edit watched files yet';
const UNCHECKED = `${NOT_YET}: a change made before a monitor's baseline is recorded is not reported.`;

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
      if (!reply) {
        return `AgentMon: first baselines were not checked: the daemon at ${socketPath} does not observe this workspace. ${UNCHECKED}`;
      }
      status = reply;
      if (reply.pending.length === 0) break;
    } catch (error) {
      // A daemon from an earlier release cannot say.
      if (error instanceof DaemonUnsupportedRequestError) return undefined;
      // A timeout may only mean a busy daemon: ask again within the bound.
      // Any other failure would only repeat.
      if (!(error instanceof DaemonTimeoutError)) {
        const reason = error instanceof Error ? error.message : String(error);
        const what =
          error instanceof DaemonConnectionError
            ? `the daemon is unreachable (${reason})`
            : reason;
        return `AgentMon: could not check first baselines: ${what}\n${UNCHECKED}`;
      }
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
    return `AgentMon: baselines may still be being taken: the daemon did not say within ${bound}. ${UNCHECKED}`;
  }
  const lines: string[] = [];
  if (status.pending.length > 0) {
    lines.push(
      `AgentMon: still taking baselines after ${bound} for: ${status.pending.join(', ')}. ${NOT_YET}: a change made before a baseline is recorded is not reported.`,
    );
  }
  if (status.failed.length > 0) {
    lines.push(
      `AgentMon: no baseline for: ${status.failed.join(', ')} (the first observation failed). ${NOT_YET}: a change made before an observation succeeds is not reported. Run \`agentmonitors monitor explain <id>\` to see why.`,
    );
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}
