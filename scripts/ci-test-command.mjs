import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:os';

const child = spawn('pnpm', process.argv.slice(2), {
  stdio: 'inherit',
  env: {
    ...process.env,
    NX_DEFAULT_OUTPUT_STYLE: 'stream',
    // Nx includes this value only in test task hashes.
    AGENTMONITORS_CI_TEST_RUN: randomUUID(),
  },
});

child.on('error', (error) => {
  console.error(`Test command could not start: ${error.message}`);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  console.log(
    `Test command exited: code=${code ?? 'none'} signal=${signal ?? 'none'}`,
  );
  process.exitCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
});
