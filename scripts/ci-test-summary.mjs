import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const dir = process.argv[2];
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
console.log(
  '\nA missing result may indicate a process exited before its report was written; inspect the test log and kernel diagnostics.',
);
