import { existsSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';

const now = Date.parse(process.env.AM_CADENCE_CLOCK);
const gate = process.env.AM_CADENCE_GATE;
globalThis.Date = new Proxy(Date, {
  construct(target, args) {
    return Reflect.construct(target, args.length ? args : [now]);
  },
  get(target, key, receiver) {
    return key === 'now' ? () => now : Reflect.get(target, key, receiver);
  },
});

let paused = false;
function pause() {
  if (paused) return;
  paused = true;
  writeFileSync(gate + '.ready', '');
  const deadline = performance.now() + 8000;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(gate + '.resume')) {
    if (performance.now() >= deadline)
      throw new Error('Cadence gate timed out');
    Atomics.wait(signal, 0, 0, 5);
  }
}

if (process.env.AM_CADENCE_PAUSE === 'before') {
  const prepare = Database.prototype.prepare;
  Database.prototype.prepare = function (query) {
    if (
      query.includes('FROM monitor_acquisition') &&
      (query.includes('attempted_at_ms, reservation') ||
        query.includes('SELECT COALESCE'))
    )
      pause();
    return prepare.call(this, query);
  };
} else if (gate && process.env.AM_CADENCE_PAUSE) {
  const transaction = Database.prototype.transaction;
  Database.prototype.transaction = function (callback) {
    const wrapped = transaction.call(this, callback);
    const immediate = wrapped.immediate;
    function withGate(...args) {
      const result = immediate(...args);
      if (
        process.env.AM_CADENCE_PAUSE === 'after'
          ? result?.schedule?.due
          : result instanceof Date
      )
        pause();
      return result;
    }
    return Object.assign(withGate, wrapped, { immediate: withGate });
  };
}
