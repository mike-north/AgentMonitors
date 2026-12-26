# 009 — Events Package

> **Status:** Draft
> **Covers:** the standalone `@agentmonitors/events` package: recording events, reactions, ordering,
> retries, retention, and how core will adopt it

Rules in §2–§7 are _current_ and describe the package, except where marked. §8 is partly _target_.

## 1. Purpose and boundary

The package records an event durably, then hands it to a reaction until the reaction has handled it. It
serves PP1 outside the monitor pipeline: a program can react to events without taking on monitors,
sessions or hosts.

- It **MUST NOT** depend on, or name, agent hosts, sources, monitors, urgency, sessions or workflows.
- It **MUST NOT** start a process or a network listener, or run anything between calls. The caller decides
  when work runs (§6).
- It is a local library over one SQLite database. It is not a distributed queue (NP1).

## 2. Storage

The caller opens the SQLite connection and passes it to `openEvents(db)`. The caller owns its file
permissions (BP4), pragmas and closing. Sharing the connection lets a caller save its own state and an
event in one transaction.

The package owns only the tables whose names start with `events_`. It creates and upgrades them itself,
one numbered migration at a time, and **MUST** refuse a database written by a newer schema version.

## 3. Recording

An **event** has an id, a sequence, a topic, a key, JSON data and the time it was recorded. It never
changes.

- `append` called inside the caller's transaction **MUST** commit or roll back with it.
- Data that `JSON.stringify` cannot encode, and a topic, key or dedupe key that is empty or not
  well-formed Unicode, **MUST** be refused without writing. Data is stored as `JSON.stringify` encodes
  it, so an `undefined` member is omitted and a `Date` becomes a string.
- With a `dedupeKey`, the first event for that topic and key is kept. The same content again returns the
  first event with `duplicate: true`. Different content **MUST** be refused. Object member order is not
  part of the content.

## 4. Reactions

A **reaction** is a named function on one topic. The name is its durable identity.

- Its first registration is durable and starts after the last event recorded so far. Registering it again
  after a restart continues from its saved place.
- An event **MUST** reach every reaction registered on its topic, even when the process that recorded it
  does not know about the reaction.
- For one reaction, events with the same key are handled one at a time, in recording order. A failing key
  **MUST NOT** hold up another key.
- Registering a known name on a different topic, or as the other kind, is refused. So is registering inside
  an open transaction, which could roll the registration back.
- If another process forgets a reaction that is registered here, the next `run()` **MUST** fail and say so.

There are two kinds.

### 4.1 Steps

A step runs synchronously, inside the transaction that marks its event handled. It returns the key's new
state, events to record, and an optional time to be woken.

- The step's result, its own writes on the same connection, and the handled mark **MUST** commit together
  or not at all.
- The result replaces the saved state and wake time. Leaving one out clears it.
- A wake runs the step without an event once its time has passed. A due wake runs before a waiting event.
- A step that returns a promise, or a wake time that is not after now, is a failure. So is a step that
  caught an error with which SQLite had already ended the transaction.

### 4.2 Handoffs

A handoff starts something outside the database, after the event has committed.

- It is called **at least once** for each event. Every call for one event and reaction carries the same
  `deliveryId`, so the receiver can recognize a repeat (NP2).
- Returning means the receiver has **accepted** the event. A receiver with long work should save it
  durably under the `deliveryId` and return, not wait for the work to finish.
- An attempt holds a lease, one minute by default. No other process starts the event during the lease.
  When the lease ends without an outcome, the attempt is lost and the event is tried again. `run()` stops
  waiting for it then, but cannot stop the function itself.

### 4.3 Pacing

`pace({ to, pacing })` is a ready-made step. The caller chooses the pacing of each event, and the step
records the event on the topic `to`, with the same key and data, when it goes out. `advancePace` is the
same decision without storage. Core uses it (§8).

| Pacing      | The event goes out                                                                         |
| ----------- | ------------------------------------------------------------------------------------------ |
| `immediate` | Now                                                                                        |
| `debounce`  | With everything held, once `ms` pass without another one                                   |
| `throttle`  | Now, unless one went out less than `ms` ago. Then it is dropped for good, never sent later |
| `rollup`    | With everything held, at the time the caller gives                                         |

- One key holds one batch, in arrival order. An event that goes out now **MUST** first send the batch.
- An event can ask to flush: if a batch is held, the batch and the event go out now.
- A batch whose time has passed goes out before a new event is considered.
- A batch and a quiet time are the step's state, so they survive a restart.
- When the clock has moved back, a quiet time keeps its remaining length.
- _Target:_ a batch does not yet do the same. It waits for its saved time, late but not lost. Core
  caps its own deadlines ([002 §2.1](./002-runtime-delivery.md)) and does not use this step.

## 5. Failures

- A failure is retried with a delay that doubles from 1 second up to 5 minutes, for at most 8 attempts.
  Each reaction can change these, or list its exact delays.
- A handoff attempt is counted before it is made, so one that kills its process still runs out of
  attempts.
- After the last attempt the key is `failed`. Its later events wait, and nothing is dropped without a
  decision. `blocked()` lists failing keys. `retry` tries again. `skip` gives up on the one event or wake
  the key is stuck on and keeps its state.
- `pending` lists the events a reaction has not handled, with the attempts and last error of each key's
  first one, and `get` reads one event.
- `defer` holds a step's key back until a given time, with a reason and without counting an attempt.
- `settle` marks all of a step's events for one key as handled without running the step, for a caller that
  did the work itself in the same transaction. It keeps the key's state.
- If a failed attempt cannot be recorded, the call **MUST** throw both errors. The event stays unhandled.
- A stored retry time further ahead than it could have been set means the clock moved back, and is ignored.
  A lease is ignored only once the clock has moved back by more than the lease's own length, so that a
  small correction does not start a running handoff twice.

## 6. Running

`run()` handles everything that is ready and waits for the handoffs it started. Steps run before
handoffs. It stops at a limit, 10,000 steps and 10,000 handoffs by default, and reports `more: true`, so
reactions that feed each other can neither hold it for ever nor keep handoffs from running.

No transaction may be open on the connection when `run()` is called or while it waits for a handoff. It
**MUST** then fail without handing off an uncommitted event. A handoff that was in progress is repeated
under the same `deliveryId`.

`runKey()` runs a step for the first event, or due wake, of one key, now. It ignores the retry time, so
that a caller can keep its own schedule. It may be called inside the caller's transaction, and then
commits or rolls back with it, including a counted failure. It does nothing for a `failed` key.

`nextRunAt()` returns when `run()` next has something to do, or nothing when only a new event can create
work. Two processes may run the same database.

## 7. Retention

Nothing is deleted automatically. `prune` removes a topic's events once every reaction on it has finished
with them and the last one finished before the given time. A pruned event's dedupe key is forgotten.
`forget` removes a reaction with its state and its unhandled events. Like registering, it is refused inside
an open transaction.

**Verification for §2–§7:** `libs/events/src/events.test.ts` covers each rule, and
`libs/events/src/pace.test.ts` covers §4.3. `libs/events/src/keys.test.ts` covers the calls about one key. `libs/events/src/crash.test.ts`
kills a real process before and after every write of a pipeline with a source, a holding step, a recording
step and a handoff, restarts it, and checks that each change is recorded once and handed off under one id.

## 8. Core adoption (_partly current_)

_Current:_ core decides debounce, throttle and rollup timing with `advancePace` (§4.3). It runs
the decision in its own admission transaction, and keeps each observation that has to wait as an event for
the step `release` until its batch goes out ([002 §4.7](./002-runtime-delivery.md)). Core's clock correction, cron windows and policy edits stay in core.

_Current:_ an observation that could not be saved is an event, and the step `materialize` saves it later
([002 §2.7](./002-runtime-delivery.md)). Core runs that step itself with `runKey`, before each monitor's
newer input, so nothing needs `run()` yet. An upgrade carries waiting retries and held batches over
([002 §3.2](./002-runtime-delivery.md)). The rest is _target_:

Core will record each observation as an event in the transaction that saves its source's state. Pacing
([002 §4](./002-runtime-delivery.md)) and materialization with session projection
([002 §5–§6](./002-runtime-delivery.md)) become steps. This replaces the external receipts ([002 §2.6.1](./002-runtime-delivery.md)).

- `MONITOR.md`, `notify` settings, urgency, session delivery and acknowledgement keep their meaning.
- Urgency stays in core. Core chooses the pacing for each event.
- Throttle keeps discarding changes made during its cooldown. Whether it should send one trailing event
  stays open (#907).
- The daemon runs no model (PP10). Work with a model behind a handoff runs in another process.
