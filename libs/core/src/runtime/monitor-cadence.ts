import { parseDuration } from '../notify/notifier.js';
import type { MonitorFrontmatter } from '../schema/types.js';
import { schedulingDefaults } from './scheduling-defaults.js';

/** The effective observation cadence for an authored monitor. @public */
export type MonitorCadence =
  | { kind: 'interval'; intervalMs: number; description: string }
  | { kind: 'cron'; cron: string; timezone: string; legacy: boolean };

/** Resolve canonical cadence and the two legacy frontmatter forms (001 §3.1). */
export function resolveMonitorCadence(
  frontmatter: MonitorFrontmatter,
): MonitorCadence {
  const { cadence, watch } = frontmatter;
  if (cadence && 'cron' in cadence) {
    return {
      kind: 'cron',
      cron: cadence.cron,
      timezone: cadence.timezone ?? 'UTC',
      legacy: false,
    };
  }
  if (
    !cadence &&
    watch.type === 'schedule' &&
    typeof watch['cron'] === 'string'
  ) {
    return {
      kind: 'cron',
      cron: watch['cron'],
      timezone:
        typeof watch['timezone'] === 'string' ? watch['timezone'] : 'UTC',
      legacy: true,
    };
  }
  const interval = cadence?.interval ?? watch['interval'];
  return typeof interval === 'string' && /^\d+[smhd]$/.test(interval)
    ? {
        kind: 'interval',
        intervalMs: parseDuration(interval),
        description: `every ${interval}`,
      }
    : {
        kind: 'interval',
        intervalMs: schedulingDefaults.defaultPollMs,
        description: `every ${String(schedulingDefaults.defaultPollMs / 1000)}s`,
      };
}
