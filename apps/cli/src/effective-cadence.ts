/** Tell the operator when the daemon's poll interval, not the monitor, sets the pace (002 §2.1). */
import type { MonitorDoctorReport } from '@agentmonitors/core';

function duration(ms: number): string {
  return ms % 1000 === 0 ? `${String(ms / 1000)}s` : `${String(ms)}ms`;
}

/**
 * Name the effective cadence and the fix in each affected rollup's `cadence`,
 * which `doctor` prints as-is.
 * @internal
 */
export function withEffectiveCadence(
  report: MonitorDoctorReport,
): MonitorDoctorReport {
  return {
    ...report,
    monitors: report.monitors.map((monitor) =>
      monitor.pollLimit
        ? {
            ...monitor,
            cadence: `${monitor.cadence} (effective every ${duration(monitor.pollLimit.pollMs)}: daemon poll interval; fix with daemon run --poll-ms ${String(monitor.pollLimit.intervalMs)})`,
          }
        : monitor,
    ),
  };
}

/**
 * One warning per monitor the daemon observes less often than it asks.
 * @internal
 */
export function describePollLimits(report: MonitorDoctorReport): string[] {
  return report.monitors.flatMap(({ id, pollLimit }) =>
    pollLimit
      ? [
          `Warning: monitor "${id}" has an interval of ${duration(pollLimit.intervalMs)}, but this daemon polls every ${duration(pollLimit.pollMs)}, so it is observed every ${duration(pollLimit.pollMs)}. ` +
            `To honor it, run \`agentmonitors daemon stop\`, then start the daemon with --poll-ms ${String(pollLimit.intervalMs)}.`,
        ]
      : [],
  );
}
