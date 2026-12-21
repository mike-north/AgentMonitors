import { defineConfig } from 'vitest/config';
import { ciReportOptions } from '../../scripts/test-isolation/config.mjs';

export default defineConfig({
  root: import.meta.dirname,
  test: {
    ...ciReportOptions,
    include: ['**/*.test.ts'],
    // Fake-host tests drive real child processes against sub-second health leases and deadlines;
    // running files one at a time keeps their timing independent of other suites' CPU load.
    fileParallelism: false,
  },
});
