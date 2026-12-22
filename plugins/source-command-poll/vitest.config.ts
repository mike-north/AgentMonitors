import { testIsolation } from '../../scripts/test-isolation/config.mjs';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    ...testIsolation,
    // A suite that discovers zero test files MUST fail rather than report a
    // false green (issue #288) — see scripts/vitest-pass-with-no-tests.test.ts.
    passWithNoTests: false,
    // Runs uncached through test:docker-smoke.
    exclude: [...configDefaults.exclude, 'src/watchdog-reaping.docker.test.ts'],
  },
});
