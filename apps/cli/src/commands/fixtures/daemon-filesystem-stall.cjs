// The FIFO blocks the thread invoking each intercepted filesystem operation,
// just as a synchronous filesystem call can block on a stalled mount.
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const processControl = require('node:child_process');

const { AM_STALL_PATH, AM_STALL_KIND, AM_STALL_FIFO, AM_STALL_MARKER } =
  process.env;
const originalOpen = fs.openSync;
const stall = () => {
  fs.writeFileSync(AM_STALL_MARKER, String(process.pid));
  return originalOpen(AM_STALL_FIFO, 'r');
};

const fork = processControl.fork;
processControl.fork = (file, args, options) => {
  if (!file.endsWith('daemon-filesystem-worker.cjs'))
    return fork(file, args, options);
  return fork(file, args, {
    ...options,
    execArgv: ['--require', __filename],
    env: { AM_STALL_PATH, AM_STALL_KIND, AM_STALL_FIFO, AM_STALL_MARKER },
  });
};

if (AM_STALL_KIND === 'scan') {
  const open = fsPromises.opendir;
  fsPromises.opendir = (file, ...args) => {
    if (file === AM_STALL_PATH) stall();
    return open(file, ...args);
  };
  const readSync = fs.readdirSync;
  fs.readdirSync = (file, ...args) => {
    if (file === AM_STALL_PATH) stall();
    return readSync(file, ...args);
  };
}

if (AM_STALL_KIND === 'parse') {
  fs.openSync = (file, ...args) => {
    if (file === AM_STALL_PATH) stall();
    return originalOpen(file, ...args);
  };
}

if (AM_STALL_KIND === 'heartbeat') {
  const resolve = fsPromises.realpath;
  fsPromises.realpath = (file, ...args) => {
    if (file === AM_STALL_PATH) stall();
    return resolve(file, ...args);
  };
}

if (AM_STALL_KIND === 'observe') {
  // Unlike the synchronous stalls above, this blocks a threadpool thread, as
  // the source's asynchronous read of a file on a hung mount does.
  const read = fsPromises.readFile;
  fsPromises.readFile = async (file, ...args) => {
    if (file === AM_STALL_PATH) await fsPromises.open(AM_STALL_FIFO, 'r');
    return read(file, ...args);
  };
}
