import { defineConfig } from 'vitest/config';
import serial from './vitest.serial.config.js';
import { killFaultTestFiles } from './src/serial-test-files.test-support.js';

/**
 * The crash-recovery suites, under the serial suite's isolation. They
 * interrupt every durable write, so they grow with the write count and have
 * their own CI job.
 */
export default defineConfig({
  test: { ...serial.test, include: killFaultTestFiles },
});
