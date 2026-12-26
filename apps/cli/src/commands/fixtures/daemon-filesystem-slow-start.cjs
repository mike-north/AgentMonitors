// Delay every filesystem helper's start, as a throttled CPU does.
const processControl = require('node:child_process');

if (process.env.AM_SLOW_START_HELPER) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
} else {
  const fork = processControl.fork;
  processControl.fork = (file, args, options) =>
    file.endsWith('daemon-filesystem-worker.cjs')
      ? fork(file, args, {
          ...options,
          execArgv: ['--require', __filename],
          env: { AM_SLOW_START_HELPER: '1' },
        })
      : fork(file, args, options);
}
