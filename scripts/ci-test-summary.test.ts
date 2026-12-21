import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';

let dir: string;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

it('prints failed test names, reasons, suite errors and incomplete report warnings', async () => {
  dir = await mkdtemp(join(tmpdir(), 'ci-summary-'));
  await writeFile(
    join(dir, 'results.json'),
    JSON.stringify({
      numFailedTests: 1,
      numFailedTestSuites: 2,
      testResults: [
        {
          name: 'example.test.ts',
          status: 'failed',
          assertionResults: [
            {
              status: 'failed',
              fullName: 'group example',
              failureMessages: ['expected 1 to be 2'],
            },
          ],
        },
        {
          name: 'broken.test.ts',
          status: 'failed',
          message: 'failed to load suite',
        },
      ],
    }),
  );
  await writeFile(join(dir, 'incomplete.json'), '{');
  const output = execFileSync(
    'node',
    [join(import.meta.dirname, 'ci-test-summary.mjs'), dir],
    {
      encoding: 'utf8',
    },
  );
  expect(output).toContain('FAIL group example');
  expect(output).toContain('expected 1 to be 2');
  expect(output).toContain('failed to load suite');
  expect(output).toContain('Cannot read result incomplete.json');
  expect(output).toContain('missing result');
});
