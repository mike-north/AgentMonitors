import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  test: {
    include: ['**/*.test.ts'],
    // Fake-host tests drive real child processes against sub-second health leases and deadlines;
    // running files one at a time keeps their timing independent of other suites' CPU load.
    fileParallelism: false,
  },
});
