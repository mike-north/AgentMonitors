import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
let dir: string;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function run(command: string, args: string[], env = process.env) {
  const outputPath = join(dir, 'output');
  const output = await open(outputPath, 'w');
  try {
    const child = spawn(command, args, {
      cwd: root,
      env,
      stdio: ['ignore', output.fd, output.fd],
    });
    const [code] = await once(child, 'close');
    return { code, report: await readFile(outputPath, 'utf8') };
  } finally {
    await output.close();
  }
}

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
  const log = join(dir, 'test.log');
  await writeFile(
    log,
    [
      ' ✓ passing.test.ts',
      ' ⎯⎯⎯ Unhandled Error ⎯⎯⎯',
      'Error: [vitest-pool]: Worker forks emitted error.',
      'Caused by: Error: Worker exited unexpectedly',
    ].join('\n'),
  );
  const { code, report: output } = await run(process.execPath, [
    join(import.meta.dirname, 'ci-test-summary.mjs'),
    dir,
    log,
  ]);
  expect(code).toBe(0);
  expect(output).toContain('FAIL group example');
  expect(output).toContain('expected 1 to be 2');
  expect(output).toContain('failed to load suite');
  expect(output).toContain('Cannot read result incomplete.json');
  expect(output).toContain('missing result');
  expect(output).toContain('Unhandled Error');
  expect(output).toContain('Worker exited unexpectedly');
  expect(output).not.toContain('passing.test.ts');
});

it.each([
  ['exit 0', 0, 'code=0 signal=none', false],
  ['exit 42', 42, 'code=42 signal=none', false],
  ['kill -TERM $$', 143, 'code=none signal=SIGTERM', false],
  ['kill -KILL $$', 137, 'code=none signal=SIGKILL', false],
  ['exit 0', 0, 'code=0 signal=none', true],
])(
  'preserves %s as %i (%s) with an unwritable log destination set to %s',
  async (command, code, status, blockedLog) => {
    dir = await mkdtemp(join(tmpdir(), 'ci-command-'));
    await writeFile(
      join(dir, 'pnpm'),
      `#!/bin/sh\necho fixture-stdout\necho fixture-stderr >&2\n${command}\n`,
      { mode: 0o700 },
    );
    const logPath = join(dir, 'test-fixture.log');
    if (blockedLog) await mkdir(logPath);
    const result = await run(
      'bash',
      ['scripts/ci-test-step.sh', 'test:fixture'],
      {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
        VITEST_REPORT_DIR: dir,
      },
    );
    expect(result.code).toBe(code);
    expect(result.report).toContain(status);
    expect(result.report).toContain('fixture-stdout');
    expect(result.report).toContain('fixture-stderr');
    if (!blockedLog) {
      const log = await readFile(logPath, 'utf8');
      expect(log).toContain('fixture-stdout');
      expect(log).toContain('fixture-stderr');
    }
  },
);
