import { cronMatchesDate, monitorCronMatchesDate } from './cron.js';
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

/** Whether a cron cadence matches now, and when it next will. @public */
export interface CronCadenceForecast {
  /** True when the minute containing `now` matches the expression. */
  dueNow: boolean;
  /**
   * Start of the first matching minute after the one containing `now`. Absent
   * when nothing matches within the next five years (for example 31 February).
   */
  nextFireAt?: Date;
}

const MINUTE_MS = 60_000;
const FORECAST_LIMIT_MS = 5 * 366 * 24 * 60 * MINUTE_MS;

/**
 * Evaluate a cron cadence with the same matcher the scheduler uses
 * (002 §2.1). This reads no runtime state and does not tick anything.
 *
 * @public
 */
export function forecastCronCadence(
  cadence: Extract<MonitorCadence, { kind: 'cron' }>,
  now: Date,
): CronCadenceForecast {
  const matcher = cadence.legacy ? cronMatchesDate : monitorCronMatchesDate;
  const matches = (cron: string, at: number): boolean =>
    matcher(cron, new Date(at), cadence.timezone);
  const current = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
  const dueNow = matches(cadence.cron, current);

  // Skip what cannot match, so a yearly expression does not test every minute:
  // to 23:00 local on a wrong date (a DST shift then lands no later than
  // midnight), and to the next local hour on a wrong hour.
  const [, hour, day, month, weekday] = cadence.cron.trim().split(/\s+/);
  const dateOnly = `* * ${String(day)} ${String(month)} ${String(weekday)}`;
  const dateAndHour = `* ${String(hour)} ${String(day)} ${String(month)} ${String(weekday)}`;
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: cadence.timezone,
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  });
  const localClock = (at: number) => {
    const [hours = 0, minutes = 0] = clock.format(at).split(':').map(Number);
    return { hours, minutes };
  };
  let at = current + MINUTE_MS;
  while (at <= current + FORECAST_LIMIT_MS) {
    if (!matches(dateOnly, at)) {
      const { hours, minutes } = localClock(at);
      at += (Math.max(23 - hours, 1) * 60 - minutes) * MINUTE_MS;
    } else if (!matches(dateAndHour, at)) {
      at += (60 - localClock(at).minutes) * MINUTE_MS;
    } else if (!matches(cadence.cron, at)) {
      at += MINUTE_MS;
    } else {
      return { dueNow, nextFireAt: new Date(at) };
    }
  }
  return { dueNow };
}
