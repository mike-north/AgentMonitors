import { testIsolation } from '../../scripts/test-isolation/config.mjs';
import { defineConfig } from 'vitest/config';

// The live PID 1 assertion depends on the Docker host and on the image behind
// its tag, so it runs apart from the cached suite (004 §2.14).
export default defineConfig({
  test: {
    ...testIsolation,
    include: ['src/watchdog-reaping.docker.test.ts'],
    passWithNoTests: false,
  },
});
