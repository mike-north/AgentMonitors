import { testIsolation } from '../../scripts/test-isolation/config.mjs';
import { configDefaults, defineConfig } from 'vitest/config';
import {
  killFaultTestFiles,
  serialTestFiles,
} from './src/serial-test-files.test-support.js';

export default defineConfig({
  test: {
    ...testIsolation,
    // A suite that discovers zero test files MUST fail rather than report a
    // false green (issue #288) — see scripts/vitest-pass-with-no-tests.test.ts.
    passWithNoTests: false,
    // CPU-isolated suites run in their own serial and uncached smoke targets.
    exclude: [
      ...configDefaults.exclude,
      ...serialTestFiles,
      ...killFaultTestFiles,
      'src/commands/cli.docker.test.ts',
    ],
  },
});
