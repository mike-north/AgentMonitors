import { expect, it } from 'vitest';
import { forecastCronCadence } from './monitor-cadence.js';

const forecast = (cron: string, now: string, timezone = 'UTC') => {
  const result = forecastCronCadence(
    { kind: 'cron', cron, timezone, legacy: false },
    new Date(now),
  );
  return [result.dueNow, result.nextFireAt?.toISOString()];
};

it.each([
  ['0 0 1 1 *', '2026-03-20T08:00:30Z', 'UTC', false, '2027-01-01T00:00'],
  ['0 9 * * 1-5', '2026-03-20T09:00:59Z', 'UTC', true, '2026-03-23T09:00'],
  ['*/15 * * * *', '2026-03-20T08:14:00Z', 'UTC', false, '2026-03-20T08:15'],
  [
    '0 9 * * *',
    '2026-03-20T00:00:00Z',
    'Asia/Kolkata',
    false,
    '2026-03-20T03:30',
  ],
  // 02:30 does not exist in New York on 8 March 2026.
  [
    '30 2 * * *',
    '2026-03-08T05:00:00Z',
    'America/New_York',
    false,
    '2026-03-09T06:30',
  ],
  ['0 0 29 2 *', '2026-03-20T00:00:00Z', 'UTC', false, '2028-02-29T00:00'],
])('forecasts %s from %s in %s', (cron, now, timezone, dueNow, next) => {
  expect(forecast(cron, now, timezone)).toEqual([dueNow, `${next}:00.000Z`]);
});

it('omits the next fire for an expression that never matches', () => {
  expect(forecast('0 0 31 2 *', '2026-03-20T00:00:00Z')).toEqual([
    false,
    undefined,
  ]);
});
