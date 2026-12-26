/**
 * Runs a small source, pacing, delivery and handoff pipeline, and kills its own
 * process just before or after the Nth write it sends to SQLite.
 * argv: write number (0 never kills), "before" | "after", database paths.
 */
import Database from 'better-sqlite3';
import { openEvents } from '../../dist/index.js';

const [, , killAtText, side, ...files] = process.argv;
const killAt = Number(killAtText);
for (const file of files) await pipeline(file);

async function pipeline(file) {
  const sqlite = new Database(file);
  sqlite.pragma('journal_mode = WAL');
  sqlite.exec(`
  CREATE TABLE IF NOT EXISTS source (id INTEGER PRIMARY KEY, seen INTEGER);
  CREATE TABLE IF NOT EXISTS delivered (n INTEGER);
  CREATE TABLE IF NOT EXISTS calls (delivery_id TEXT);
`);

  let writes = 0;
  const counted = (write) => {
    writes += 1;
    const last = writes === killAt;
    if (last && side === 'before') process.kill(process.pid, 'SIGKILL');
    const result = write();
    if (last) process.kill(process.pid, 'SIGKILL');
    return result;
  };
  const db = {
    get inTransaction() {
      return sqlite.inTransaction;
    },
    exec: (sql) => counted(() => sqlite.exec(sql)),
    prepare: (sql) => {
      const statement = sqlite.prepare(sql);
      return {
        get: (...params) => statement.get(...params),
        all: (...params) => statement.all(...params),
        run: (...params) => counted(() => statement.run(...params)),
      };
    },
  };

  let now = 1_000_000;
  const events = openEvents(db, { clock: () => new Date(now) });
  events.react({
    name: 'hold',
    on: 'observed',
    step: ({ cause, state, now: at }) => {
      const held = state ?? [];
      if (cause.kind === 'wake') {
        return {
          emit: held.map((n) => ({ topic: 'paced', key: 'm', data: n })),
        };
      }
      return {
        state: [...held, cause.event.data],
        wakeAt: new Date(at.getTime() + 1_000),
      };
    },
  });
  events.react({
    name: 'deliver',
    on: 'paced',
    step: ({ cause }) => {
      db.prepare('INSERT INTO delivered VALUES (?)').run(cause.event.data);
    },
  });
  events.react({
    name: 'start',
    on: 'paced',
    run: (_event, { deliveryId }) => {
      db.prepare('INSERT INTO calls VALUES (?)').run(deliveryId);
    },
  });

  // The source finds changes 1 to 3, saving its position with each event.
  for (;;) {
    const seen = sqlite.prepare('SELECT seen FROM source').get()?.seen ?? 0;
    if (seen === 3) break;
    sqlite
      .transaction(() => {
        events.append({ topic: 'observed', key: 'm', data: seen + 1 });
        db.prepare('INSERT OR REPLACE INTO source VALUES (1, ?)').run(seen + 1);
      })
      .immediate();
    await events.run();
  }
  for (let next = events.nextRunAt(); next; next = events.nextRunAt()) {
    now = next.getTime();
    await events.run();
  }
  sqlite.close();
}
