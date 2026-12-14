import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { URL } from 'node:url';
import Database from 'better-sqlite3';

const now = Date.parse(process.env.AM_CADENCE_CLOCK);
const gate = process.env.AM_CADENCE_GATE;
const requests = process.env.AM_CADENCE_REQUESTS;
globalThis.fetch = (url) => {
  appendFileSync(requests, new URL(url).pathname + '\n');
  return Promise.resolve(
    new globalThis.Response('{"ok": true}', {
      headers: { 'Content-Type': 'application/json' },
    }),
  );
};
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

const stage = process.env.AM_CADENCE_STAGE;
if (stage === 'before') {
  const prepare = Database.prototype.prepare;
  Database.prototype.prepare = function (query) {
    if (
      query.includes('FROM monitor_acquisition') &&
      query.includes('attempted_at_ms, reservation')
    )
      pause();
    return prepare.call(this, query);
  };
} else if (gate && stage === 'armed') {
  const transaction = Database.prototype.transaction;
  Database.prototype.transaction = function (callback) {
    const wrapped = transaction.call(this, callback);
    const immediate = wrapped.immediate;
    function withGate(...args) {
      const result = immediate(...args);
      if (result?.reservation) pause();
      return result;
    }
    return Object.assign(withGate, wrapped, { immediate: withGate });
  };
} else if (stage === 'supersede') {
  // Allow this tick to replace the committed token while its owner is paused.
  const writer = new Database(process.env.AGENTMONITORS_DB, {
    fileMustExist: true,
  });
  try {
    const { changes } = writer
      .prepare(
        `UPDATE monitor_acquisition SET dispatching = 0
         WHERE monitor_id = 'api' AND reservation IS NOT NULL AND dispatching > 0`,
      )
      .run();
    if (changes !== 1) throw new Error('Expected one armed source reservation');
  } finally {
    writer.close();
  }
}
