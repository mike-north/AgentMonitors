/** One tick's outcome, as `daemon once`, the daemon log and `daemon status` report it. */
import type { RuntimeTickResult } from '@agentmonitors/core';
import type { LastTickReport } from './daemon-replies.js';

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

/** Keep what a finished tick could not run, for `daemon status`. */
export function describeTick(result: RuntimeTickResult): LastTickReport {
  return {
    completedAt: new Date().toISOString(),
    // Cadence waits are healthy; only monitors that cannot run count.
    skipped: result.skippedMonitors.flatMap((entry) =>
      entry.validationError === undefined
        ? []
        : [{ monitorId: entry.monitorId, reason: entry.validationError }],
    ),
    errored: result.erroredObservations.map(({ monitorId, message }) => ({
      monitorId,
      message,
    })),
  };
}

/** Longest reason or message `daemon status` prints per monitor in text. */
const STATUS_DETAIL_LIMIT = 120;

/**
 * One line of bounded length. The middle is elided because a diagnostic names
 * the problem at its start and often the cause or position at its end.
 */
function statusDetail(text: string): string {
  const chars = Array.from(text.replace(/\s*\n\s*/g, ' '));
  if (chars.length <= STATUS_DETAIL_LIMIT) return chars.join('');
  const head = Math.ceil((STATUS_DETAIL_LIMIT - 1) / 2);
  const tail = STATUS_DETAIL_LIMIT - 1 - head;
  return `${chars.slice(0, head).join('')}…${chars.slice(-tail).join('')}`;
}

/** The `daemon status` text line, or nothing when the last tick was clean. */
export function lastTickLine(report: LastTickReport): string | undefined {
  const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ');
  if (report.failure !== undefined) {
    return `Last tick: failed (${oneLine(report.failure)})`;
  }
  const parts: string[] = [];
  const count = (n: number) => `${String(n)} monitor${n === 1 ? '' : 's'}`;
  if (report.skipped.length > 0) {
    const details = report.skipped
      .map((entry) => `${entry.monitorId}: ${statusDetail(entry.reason)}`)
      .join('; ');
    parts.push(`${count(report.skipped.length)} skipped (${details})`);
  }
  if (report.errored.length > 0) {
    const details = report.errored
      .map((entry) => `${entry.monitorId}: ${statusDetail(entry.message)}`)
      .join('; ');
    parts.push(`${count(report.errored.length)} errored (${details})`);
  }
  return parts.length > 0 ? `Last tick: ${parts.join(', ')}` : undefined;
}
