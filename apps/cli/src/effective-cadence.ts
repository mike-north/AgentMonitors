/** Tell the operator when the daemon's poll interval, not the monitor, sets the pace (002 §2.1). */
import type { MonitorDoctorReport } from '@agentmonitors/core';

function duration(ms: number): string {
  return ms % 1000 === 0 ? `${String(ms / 1000)}s` : `${String(ms)}ms`;
}

/**
 * One command for every limited monitor, so their fixes cannot disagree: it
 * polls at the shortest limited interval. `reapAfterMs` 0 keeps the restarted
 * daemon from reaping, as the running one does not.
 */
function restartCommand(
  report: MonitorDoctorReport,
  reapAfterMs: number | undefined,
): string | undefined {
  const intervals = report.monitors.flatMap(({ pollLimit }) =>
    pollLimit && pollLimit.intervalMs > 0 ? [pollLimit.intervalMs] : [],
  );
  if (intervals.length === 0) return undefined;
  const reap = reapAfterMs === 0 ? ' --reap-after-ms 0' : '';
  return `agentmonitors daemon run --detach --poll-ms ${String(Math.min(...intervals))}${reap}`;
}

/**
 * Name the effective cadence and the fix in each affected rollup's `cadence`,
 * which `doctor` prints as-is.
 * @internal
 */
export function withEffectiveCadence(
  report: MonitorDoctorReport,
  reapAfterMs: number | undefined,
): MonitorDoctorReport {
  const command = restartCommand(report, reapAfterMs);
  const fix = command ? `; fix with daemon stop, then ${command}` : '';
  return {
    ...report,
    monitors: report.monitors.map((monitor) =>
      monitor.pollLimit
        ? {
            ...monitor,
            cadence: `${monitor.cadence} (effective every ${duration(monitor.pollLimit.effectiveMs)}: daemon poll interval${fix})`,
          }
        : monitor,
    ),
  };
}

/**
 * One warning per monitor the daemon observes less often than it asks, then one
 * line with the restart command.
 * @internal
 */
export function describePollLimits(
  report: MonitorDoctorReport,
  reapAfterMs: number | undefined,
): string[] {
  const warnings = report.monitors.flatMap(({ id, pollLimit }) =>
    pollLimit
      ? [
          `Warning: monitor "${id}" has an interval of ${duration(pollLimit.intervalMs)}, but this daemon polls every ${duration(pollLimit.pollMs)}, so it is observed every ${duration(pollLimit.effectiveMs)}.`,
        ]
      : [],
  );
  const command = restartCommand(report, reapAfterMs);
  return command
    ? [
        ...warnings,
        `To poll at the shortest of these intervals, run \`agentmonitors daemon stop\`, then \`${command}\`.`,
      ]
    : warnings;
}
