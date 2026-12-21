import { createReadStream } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

const [, , dir, consoleLog] = process.argv;
let files = [];
try {
  files = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();
} catch (error) {
  console.log(`Cannot read test results in ${dir}: ${error.message}`);
}
if (!files.length) {
  console.log(
    'No completed Vitest result files found; a process may have exited before writing one.',
  );
}
for (const file of files) {
  try {
    const report = JSON.parse(await readFile(join(dir, file), 'utf8'));
    console.log(
      `\n${file}: ${report.numFailedTests ?? '?'} failed tests, ${report.numFailedTestSuites ?? '?'} failed suites`,
    );
    for (const suite of report.testResults ?? []) {
      if (
        suite.status !== 'failed' &&
        !suite.assertionResults?.some((test) => test.status === 'failed')
      )
        continue;
      console.log(`  ${suite.name}`);
      if (suite.message) console.log(suite.message);
      for (const test of suite.assertionResults ?? []) {
        if (test.status !== 'failed') continue;
        console.log(`  FAIL ${test.fullName ?? test.title}`);
        for (const message of test.failureMessages ?? []) console.log(message);
      }
    }
  } catch (error) {
    console.log(`Cannot read result ${file}: ${error.message}`);
  }
}

// Vitest 4.0.18 reports worker exits and unhandled errors on the console.
if (consoleLog) {
  try {
    const lines = createInterface({
      input: createReadStream(consoleLog),
      crlfDelay: Infinity,
    });
    let remainingContext = 0;
    for await (const rawLine of lines) {
      const line = stripVTControlCharacters(rawLine);
      if (
        /\bUnhandled (?:Errors?|Rejection)\b|\bWorker exited unexpectedly\b|\b(?:SIGKILL|SIGTERM|SIGABRT|SIGSEGV)\b|\b(?:Killed|Aborted|Segmentation fault)(?: \(core dumped\))?\s*$/i.test(
          line,
        )
      ) {
        if (!remainingContext) console.log('\nProcess errors from test output');
        remainingContext = 8;
      }
      if (remainingContext) {
        console.log(line);
        remainingContext--;
      }
    }
  } catch (error) {
    console.log(`Cannot read test console log ${consoleLog}: ${error.message}`);
  }
}
console.log(
  '\nA missing result may indicate a process exited before its report was written; inspect the test log and kernel diagnostics.',
);
