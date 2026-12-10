import { parseDuration } from '../notify/notifier.js';
import type { ObservationSource } from '../observation/types.js';
import type { MonitorFrontmatter } from '../schema/types.js';
import { schedulingDefaults } from './scheduling-defaults.js';

const DEFAULT_POLL_MS = 30_000;
// These sources already had five-minute intervals before they supplied metadata.
const LEGACY_SOURCE_DEFAULTS = new Map<string, number>([
  ['api-poll', schedulingDefaults.apiPollMs],
  ['schedule', schedulingDefaults.defaultPollMs],
]);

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
  const sourceDefault = source?.defaultPollMs;
  const intervalMs =
    typeof sourceDefault === 'number' &&
    Number.isFinite(sourceDefault) &&
    sourceDefault > 0
      ? sourceDefault
      : (LEGACY_SOURCE_DEFAULTS.get(watch.type) ?? DEFAULT_POLL_MS);
  return {
    kind: 'interval',
    intervalMs,
    description: `every ${String(intervalMs / 1000)}s`,
  };
}
