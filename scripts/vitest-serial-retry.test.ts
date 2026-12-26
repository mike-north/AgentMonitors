/**
 * The daemon gate must expose a failing first attempt. A suite-wide retry can
 * turn a durable-state defect into a green run and erase its diagnostic signal.
 */
import { expect, it } from 'vitest';
import killFault from '../apps/cli/vitest.kill-fault.config.js';
import serial from '../apps/cli/vitest.serial.config.js';

it.each([
  ['serial', serial],
  ['kill-fault', killFault],
])('requires %s daemon tests to pass on their first attempt', (_, config) => {
  expect(config.test?.retry ?? 0).toBe(0);
});
