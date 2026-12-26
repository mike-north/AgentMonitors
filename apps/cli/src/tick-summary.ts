/** Text shared by `daemon once` and the daemon log for one tick's outcome. */
import type { RuntimeTickResult } from '@agentmonitors/core';

/**
 * Append per-monitor errored lines to a tick summary so a non-zero errored
 * count is visible without a verbose flag (issue #117). Returns the summary
 * unchanged when nothing errored, so the genuine no-change case stays clean.
 */
export function appendErroredLines(
  summary: string,
  errored: RuntimeTickResult['erroredObservations'],
): string {
  if (errored.length === 0) return summary;
  const lines = errored.map((e) => `  ${e.monitorId}: ${e.message}`);
  return [summary, ...lines].join('\n');
}

/**
 * Append a skipped-monitors suffix to a tick summary so a second `daemon once`
 * run within a monitor's next-due window is never mistaken for "no monitors
 * found" (issue #152). Returns the summary unchanged when nothing was skipped.
 *
 * Cadence skips report their count and soonest next-due time so
 * an author immediately knows how long to wait, e.g.:
 *   `(2 not yet due — next due in 28s)`
 *
 * Source-config skips instead name the monitor and validation diagnostic;
 * correcting config, rather than waiting, is required to resume observation.
 * The cadence wording "not yet due" is accurate for both
 * interval-based monitors (file-fingerprint, api-poll) and schedule monitors
 * whose cron window has not opened, avoiding "interval not elapsed" language
 * that would be misleading for cron-driven sources.
 */
export function appendSkippedSuffix(
  summary: string,
  skipped: RuntimeTickResult['skippedMonitors'],
  now: Date,
): string {
  const notDue = skipped.filter((entry) => entry.nextDueAt !== undefined);
  if (notDue.length > 0) {
    const soonestMs = Math.min(
      ...notDue.map((entry) => entry.nextDueAt.getTime() - now.getTime()),
    );
    const soonestSec = Math.max(0, Math.ceil(soonestMs / 1000));
    summary += ` (${String(notDue.length)} not yet due — next due in ${String(soonestSec)}s)`;
  }
  // Invalid config needs author action, not a fictitious next-due countdown.
  // Include the complete shared diagnostic even when this tick emitted nothing.
  for (const entry of skipped) {
    if (entry.waitingForCron) {
      summary += `\n  ${entry.monitorId}: waiting for a matching cron minute`;
    } else if (entry.validationError !== undefined) {
      summary += `\n  ${entry.monitorId}: skipped — ${entry.validationError}`;
    }
  }
  return summary;
}
