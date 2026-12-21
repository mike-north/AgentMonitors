/** Shared, opt-out-free boundary used by every maintained Vitest entry point. */
import { fileURLToPath, URL } from 'node:url';
import { basename, join } from 'node:path';

// A process-specific file also prevents nested Vitest runs from overwriting
// their parent's results. The console reporter stays at its normal default.
export const ciReportOptions =
  process.env.CI && process.env.VITEST_REPORT_DIR
    ? {
        reporters: /** @type {['default', 'json']} */ (['default', 'json']),
        outputFile: {
          json: join(
            process.env.VITEST_REPORT_DIR,
            `${basename(process.cwd())}-${process.pid}.json`,
          ),
        },
      }
    : {};

/** Absolute paths also work when a subprocess fixture inherits a package config. @internal */
export const testIsolation = {
  ...ciReportOptions,
  globalSetup: [fileURLToPath(new URL('./global-setup.mjs', import.meta.url))],
  setupFiles: [fileURLToPath(new URL('./setup.mjs', import.meta.url))],
};
