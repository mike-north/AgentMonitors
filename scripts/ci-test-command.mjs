import { spawn } from 'node:child_process';

// Inherit output so Nx can stream it directly into the job log.
const child = spawn('pnpm', process.argv.slice(2), { stdio: 'inherit' });
child.on('error', (error) => {
  console.error(`Test command could not start: ${error.message}`);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  console.log(
    `Test command exited: code=${code ?? 'none'} signal=${signal ?? 'none'}`,
  );
  process.exitCode = code ?? 1;
});
