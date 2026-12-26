# @agentmonitors/events

A durable event log for local programs. It records an event in SQLite, then hands it to your code until
your code has handled it, across crashes and restarts.

It is part of [Agent Monitors](https://agentmonitors.io), but it works alone. It starts no process or
server, and does nothing between your calls.

```sh
npm install @agentmonitors/events better-sqlite3
```

```ts
import Database from 'better-sqlite3';
import { openEvents } from '@agentmonitors/events';

const db = new Database('app.sqlite');
const events = openEvents(db);

// A step runs inside the transaction that marks the event handled.
events.react({
  name: 'save-order',
  on: 'order',
  step: ({ cause }) => {
    if (cause.kind === 'event') {
      db.prepare('INSERT INTO orders VALUES (?)').run(cause.event.key);
    }
    return undefined;
  },
});

// A handoff starts something elsewhere. It may be called more than once for an
// event, always with the same deliveryId. Returning accepts the event.
events.react({
  name: 'start-job',
  on: 'order',
  run: async (event, { deliveryId }) => {
    await jobs.start({ id: deliveryId, input: event.data });
  },
});

events.append({ topic: 'order', key: 'order-17', data: { total: 40 } });
await events.run();
```

## What to know

- **Order:** events with the same key are handled one at a time, in order. Other keys are not held up.
- **State and timers:** a step can return `state` and `wakeAt`. It gets the state back next time, and runs
  again at that time without a new event. Call `run()` at `nextRunAt()`.
- **Pacing:** `pace()` is a ready-made step that debounces, throttles or rolls up events by key.
- **Failures:** a failed event is retried with growing delays, 8 attempts by default. After that its key
  stays blocked until you call `retry` or `skip`. See `blocked()`.
- **One key at a time:** `runKey()` runs a step for one key now, `defer()` holds a key back, and `pending()`
  lists what a reaction has not handled.
- **Your transactions:** `append` inside a transaction you opened commits or rolls back with it. Don't keep
  one open across an `await` while `run()` is in progress on the same connection: `run()` fails if you do.
- **Slow handoffs:** an attempt that outlasts its lease, one minute by default, counts as lost and is
  repeated. Set `leaseMs` higher for slow receivers.
- **Repeats:** pass a `dedupeKey` to record an event at most once.
- **Cleanup:** nothing is deleted until you call `prune`.

The full contract is
[`docs/specs/009-events-package.md`](https://github.com/mike-north/AgentMonitors/blob/main/docs/specs/009-events-package.md).

## Requirements

Node.js `>=24`, and a connection to SQLite 3.43 or newer, such as `better-sqlite3`.

## License

MIT © Mike North
