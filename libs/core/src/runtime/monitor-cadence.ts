import { parseDuration } from '../notify/notifier.js';
import type { ObservationSource } from '../observation/types.js';
import type { MonitorFrontmatter } from '../schema/types.js';
import { schedulingDefaults } from './scheduling-defaults.js';

/** The effective observation cadence for an authored monitor. @public */
export type MonitorCadence =
  | { kind: 'interval'; intervalMs: number; description: string }
  | { kind: 'cron'; cron: string; timezone: string; legacy: boolean };

/** Resolve authored and legacy cadence settings with the shared fallback. @public */
export function resolveMonitorCadence(
  frontmatter: MonitorFrontmatter,
): MonitorCadence {
  return resolveMonitorCadenceForSource(frontmatter, undefined);
}

/** Resolve authored cadence, legacy timing, or the registered source's default. @public */
export function resolveMonitorCadenceForSource(
  frontmatter: MonitorFrontmatter,
  source: Pick<ObservationSource, 'defaultPollMs'> | undefined,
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
  if (typeof interval === 'string' && /^\d+[smhd]$/.test(interval)) {
    return {
      kind: 'interval',
      intervalMs: parseDuration(interval),
      description: `every ${interval}`,
    };
  }
  const sourceDefault = source?.defaultPollMs;
  const intervalMs =
    typeof sourceDefault === 'number' &&
    Number.isFinite(sourceDefault) &&
    sourceDefault > 0
      ? Math.ceil(sourceDefault)
      : schedulingDefaults.defaultPollMs;
  return {
    kind: 'interval',
    intervalMs,
    description: `every ${String(intervalMs / 1000)}s`,
  };
}
