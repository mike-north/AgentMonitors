import { parseDuration } from '../notify/notifier.js';
import type { ObservationSource } from '../observation/types.js';
import type { MonitorFrontmatter } from '../schema/types.js';

const DEFAULT_POLL_MS = 30_000;

/** The effective observation cadence for an authored monitor. @public */
export type MonitorCadence =
  | { kind: 'interval'; intervalMs: number; description: string }
  | { kind: 'cron'; cron: string; timezone: string; legacy: boolean };

/** Resolve authored cadence, legacy frontmatter, or the source's default (001 §3.1). */
export function resolveMonitorCadence(
  frontmatter: MonitorFrontmatter,
  source?: Pick<ObservationSource, 'defaultPollMs'>,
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
  const intervalMs = source?.defaultPollMs ?? DEFAULT_POLL_MS;
  return {
    kind: 'interval',
    intervalMs,
    description: `every ${String(intervalMs / 1000)}s`,
  };
}
