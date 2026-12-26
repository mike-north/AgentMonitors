import { randomUUID } from 'node:crypto';
import { inTransaction, migrate } from './database.js';
import {
  EventConflictError,
  EventDataError,
  type AppendResult,
  type BlockedKey,
  type DeferOptions,
  type EventDatabase,
  type EventInput,
  type EventRecord,
  type EventStatement,
  type Events,
  type EventsOptions,
  type HandoffReaction,
  type KeyResult,
  type PendingEvent,
  type PendingOptions,
  type PruneOptions,
  type Reaction,
  type RetryPolicy,
  type RunResult,
  type StepCause,
  type StepInput,
  type StepReaction,
  type StepResult,
} from './types.js';

const MAX_ERROR_LENGTH = 2_000;
/** The longest delay `setTimeout` accepts. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const LOST_ATTEMPT =
  'The last attempt did not finish: its process stopped or it outlasted its lease.';
const ENDED_TRANSACTION =
  'The step ran into an error that ended its transaction.';
const OPEN_TRANSACTION =
  'run() cannot work while a transaction is open on its connection.';

type SqlInteger = number | bigint;

interface EventRow {
  sequence: SqlInteger;
  id: string;
  topic: string;
  key: string;
  data: string;
  recorded_at: SqlInteger;
}

interface KeyRow {
  state: string | null;
  wake_at: SqlInteger | null;
  attempting: 'event' | 'wake' | null;
  attempts: SqlInteger;
  last_error: string | null;
  next_attempt_at: SqlInteger | null;
  attempted_at: SqlInteger | null;
  failed: SqlInteger;
  lease_token: string | null;
  lease_until: SqlInteger | null;
  lease_ms: SqlInteger | null;
}

interface PendingRow extends Omit<EventRow, 'data' | 'topic'> {
  bytes: SqlInteger;
  attempts: SqlInteger | null;
  last_error: string | null;
  next_attempt_at: SqlInteger | null;
  attempted_at: SqlInteger | null;
  lease_until: SqlInteger | null;
  failed: SqlInteger | null;
}

interface Timing {
  maxAttempts: number;
  /** The delay after a number of failures. */
  delayMs: (attempts: number) => number;
  maxDelayMs: number;
  leaseMs: number;
}

interface Registered {
  reaction: Reaction;
  timing: Timing;
  /** Tells this registration from a later one with the same name. */
  id: string;
  /** Keys found ready but not tried yet, so each gets a turn. */
  backlog: string[];
}

interface ClaimedHandoff {
  reaction: HandoffReaction;
  timing: Timing;
  event: EventRecord;
  attempt: number;
  token: string;
}

/**
 * Open the event log in `db`, creating or upgrading this package's own tables.
 * @public
 */
export function openEvents(
  db: EventDatabase,
  options: EventsOptions = {},
): Events {
  migrate(db);
  return new SqliteEvents(db, options);
}

class SqliteEvents implements Events {
  private readonly reactions = new Map<string, Registered>();
  private readonly statements = new Map<string, EventStatement>();
  private stepping = false;
  private readonly clock: () => Date;
  private readonly runLimit: number;
  private readonly handoffConcurrency: number;

  constructor(
    private readonly db: EventDatabase,
    options: EventsOptions,
  ) {
    this.clock = options.clock ?? (() => new Date());
    this.runLimit = positiveInteger(options.runLimit ?? 10_000, 'runLimit');
    this.handoffConcurrency = positiveInteger(
      options.handoffConcurrency ?? 8,
      'handoffConcurrency',
    );
  }

  append(input: EventInput): AppendResult {
    // Without this, a retried step would record the event again each time.
    if (this.stepping && !this.db.inTransaction) {
      throw new Error(ENDED_TRANSACTION);
    }
    requireText(input.topic, 'topic');
    requireText(input.key, 'key');
    if (input.dedupeKey !== undefined) {
      requireText(input.dedupeKey, 'dedupeKey');
    }
    const data = encode(input.data, 'Event data');
    return inTransaction(this.db, () => {
      if (input.dedupeKey !== undefined) {
        const existing = this.prepare(
          'SELECT * FROM events_log WHERE topic = ? AND dedupe_key = ?',
        ).get(input.topic, input.dedupeKey) as EventRow | undefined;
        if (existing) {
          if (
            existing.key !== input.key ||
            canonical(existing.data) !== canonical(data)
          ) {
            throw new EventConflictError(input.topic, existing.id);
          }
          return { event: toEvent(existing), duplicate: true };
        }
      }
      const id = randomUUID();
      this.prepare(
        `INSERT INTO events_log (id, topic, key, data, dedupe_key, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.topic,
        input.key,
        data,
        input.dedupeKey ?? null,
        this.nowMs(),
      );
      const row = this.prepare('SELECT * FROM events_log WHERE id = ?').get(
        id,
      ) as EventRow;
      return { event: toEvent(row), duplicate: false };
    });
  }

  react(reaction: Reaction): void {
    requireText(reaction.name, 'reaction name');
    requireText(reaction.on, 'topic');
    if (this.db.inTransaction) {
      throw new Error('react() cannot be called inside a transaction.');
    }
    if (this.reactions.has(reaction.name)) {
      throw new Error(`Reaction "${reaction.name}" is already registered.`);
    }
    const timing: Timing = {
      ...retryTiming(reaction.retry),
      leaseMs: positiveInteger(
        ('run' in reaction ? reaction.leaseMs : undefined) ?? 60_000,
        'leaseMs',
      ),
    };
    const kind = 'step' in reaction ? 'step' : 'handoff';
    const id = inTransaction(this.db, () => {
      const existing = this.prepare(
        'SELECT id, topic, kind FROM events_reactions WHERE name = ?',
      ).get(reaction.name) as
        | { id: string; topic: string; kind: string }
        | undefined;
      if (!existing) {
        const created = randomUUID();
        this.prepare(
          `INSERT INTO events_reactions (name, id, topic, kind, queued_through)
             SELECT ?, ?, ?, ?, COALESCE(MAX(sequence), 0) FROM events_log`,
        ).run(reaction.name, created, reaction.on, kind);
        return created;
      }
      if (existing.topic !== reaction.on) {
        throw new Error(
          `Reaction "${reaction.name}" is recorded on topic "${existing.topic}", not "${reaction.on}". Use a new name, or forget the old reaction first.`,
        );
      }
      if (existing.kind !== kind) {
        throw new Error(
          `Reaction "${reaction.name}" is recorded as a ${existing.kind}, not a ${kind}. Use a new name, or forget the old reaction first.`,
        );
      }
      return existing.id;
    });
    this.reactions.set(reaction.name, { reaction, timing, id, backlog: [] });
  }

  async run(): Promise<RunResult> {
    const result: RunResult = { handled: 0, errors: [], more: false };
    // Separate limits, so steps that feed each other cannot starve handoffs.
    let stepsLeft = this.runLimit;
    let handoffsLeft = this.runLimit;
    const active = new Set<Promise<void>>();
    const failures: unknown[] = [];

    try {
      for (;;) {
        if (failures.length > 0) throw failures[0];
        // Other code can open a transaction while a handoff is awaited.
        if (this.db.inTransaction) throw new Error(OPEN_TRANSACTION);

        // Steps first, so a slow handoff cannot delay work that is ready.
        stepsLeft = this.runSteps(stepsLeft, result);

        while (active.size < this.handoffConcurrency && handoffsLeft > 0) {
          const claimed = this.claimNextHandoff();
          if (!claimed) break;
          handoffsLeft -= 1;
          const handoff: Promise<void> = this.performHandoff(claimed, result)
            .catch((error: unknown) => {
              failures.push(error);
            })
            .finally(() => active.delete(handoff));
          active.add(handoff);
        }
        if (active.size === 0) {
          const limited = stepsLeft === 0 || handoffsLeft === 0;
          return { ...result, more: limited && this.isReadyNow() };
        }
        await Promise.race(active);
      }
    } finally {
      // Even after an error, no claimed handoff outlives this call unsaved.
      await Promise.all(active);
    }
  }

  nextRunAt(): Date | undefined {
    const now = this.nowMs();
    let earliest: number | undefined;
    for (const registered of this.reactions.values()) {
      const { reaction, timing } = registered;
      // A reaction forgotten elsewhere counts as ready, so `run` reports it.
      if (this.hasNewEvents(registered) !== false) return new Date(now);
      const row = this.prepare(
        `SELECT MIN(CASE
             WHEN ${LEASED} THEN lease_until
             WHEN attempting IS NOT NULL THEN
               CASE WHEN ${CLOCK_MOVED_BACK} THEN :now ELSE next_attempt_at END
             WHEN EXISTS (${QUEUED}) THEN :now
             ELSE wake_at
           END) AS at
           FROM events_keys AS k WHERE reaction = :reaction AND failed = 0`,
      ).get({
        now,
        delay: timing.maxDelayMs,
        reaction: reaction.name,
      }) as { at: SqlInteger | null };
      if (row.at === null) continue;
      earliest = Math.min(earliest ?? Infinity, Math.max(now, Number(row.at)));
    }
    return earliest === undefined ? undefined : new Date(earliest);
  }

  runKey(reaction: string, key: string): KeyResult | undefined {
    const { registered, step } = this.registeredStep(reaction);
    const result: RunResult = { handled: 0, errors: [], more: false };
    inTransaction(this.db, () => {
      this.queueNewEvents(registered);
      // An attempt clears this again, whether it succeeds or fails.
      this.prepare(
        'UPDATE events_keys SET next_attempt_at = NULL WHERE reaction = ? AND key = ?',
      ).run(reaction, key);
    });
    if (!this.runStep(registered, step, key, result)) return undefined;
    const [failure] = result.errors;
    return failure
      ? { handled: false, error: failure.error }
      : { handled: true };
  }

  defer(
    reaction: string,
    key: string,
    { until, reason }: DeferOptions,
  ): boolean {
    const { registered } = this.registeredStep(reaction);
    return inTransaction(this.db, () => {
      this.queueNewEvents(registered);
      if (!this.headEvent(reaction, key)) return false;
      const { changes } = this.prepare(
        `UPDATE events_keys SET attempting = 'event', last_error = ?,
             next_attempt_at = ?, attempted_at = ?
           WHERE reaction = ? AND key = ? AND failed = 0
             AND attempting IS NOT 'wake'`,
      ).run(errorText(reason), until.getTime(), this.nowMs(), reaction, key);
      return Number(changes) === 1;
    });
  }

  get(eventId: string): EventRecord | undefined {
    const row = this.prepare('SELECT * FROM events_log WHERE id = ?').get(
      eventId,
    ) as EventRow | undefined;
    return row && toEvent(row);
  }

  pending(
    reaction: string,
    { key, id, limit }: PendingOptions = {},
  ): PendingEvent[] {
    const rows = this.prepare(
      `WITH waiting (sequence) AS (
           SELECT sequence FROM events_queue
             WHERE reaction = :reaction ${key === undefined ? '' : 'AND key = :key'}
               ${id === undefined ? '' : 'AND sequence = (SELECT sequence FROM events_log WHERE id = :id)'}
           UNION ALL
           SELECT l.sequence FROM events_reactions AS r
             JOIN events_log AS l
               ON l.topic = r.topic AND l.sequence > r.queued_through
             WHERE r.name = :reaction ${key === undefined ? '' : 'AND l.key = :key'}
               ${id === undefined ? '' : 'AND l.id = :id'}
           ORDER BY sequence LIMIT :limit
         )
         SELECT l.id, l.key, l.sequence, l.recorded_at,
           OCTET_LENGTH(l.data) AS bytes,
           k.attempts, k.last_error, k.next_attempt_at, k.attempted_at,
           k.lease_until, k.failed
         FROM waiting JOIN events_log AS l USING (sequence)
         LEFT JOIN events_keys AS k
           ON k.reaction = :reaction AND k.key = l.key
             AND k.last_error IS NOT NULL AND k.attempting = 'event'
             AND l.sequence = (SELECT MIN(q.sequence) FROM events_queue AS q
               WHERE q.reaction = k.reaction AND q.key = k.key)
         ORDER BY l.sequence`,
    ).all({
      reaction,
      ...(key === undefined ? {} : { key }),
      ...(id === undefined ? {} : { id }),
      limit: limit ?? -1,
    }) as PendingRow[];
    return rows.map((row) => {
      const next = row.next_attempt_at ?? row.lease_until;
      return {
        id: row.id,
        key: row.key,
        sequence: Number(row.sequence),
        recordedAt: new Date(Number(row.recorded_at)),
        bytes: Number(row.bytes),
        status:
          row.last_error === null
            ? 'waiting'
            : Number(row.failed) === 1
              ? 'failed'
              : 'retrying',
        attempts: Number(row.attempts ?? 0),
        ...(row.last_error === null ? {} : { lastError: row.last_error }),
        ...(next === null ? {} : { nextAttemptAt: new Date(Number(next)) }),
        ...(row.attempted_at === null
          ? {}
          : { attemptedAt: new Date(Number(row.attempted_at)) }),
      };
    });
  }

  blocked(): BlockedKey[] {
    const rows = this.prepare(
      `SELECT * FROM events_keys WHERE last_error IS NOT NULL
         ORDER BY reaction, key`,
    ).all() as (KeyRow & { reaction: string; key: string })[];
    return rows.map((row) => {
      const next = row.next_attempt_at ?? row.lease_until;
      return {
        reaction: row.reaction,
        key: row.key,
        status: Number(row.failed) === 1 ? 'failed' : 'retrying',
        attempts: Number(row.attempts),
        lastError: row.last_error ?? '',
        ...(Number(row.failed) === 1 || next === null
          ? {}
          : { nextAttemptAt: new Date(Number(next)) }),
      };
    });
  }

  retry(reaction: string, key: string): boolean {
    return inTransaction(this.db, () => {
      if (!this.stuckKey(reaction, key)) return false;
      this.prepare(
        `UPDATE events_keys SET attempts = 0, next_attempt_at = NULL,
             attempted_at = ?, failed = 0, lease_token = NULL,
             lease_until = NULL, lease_ms = NULL
           WHERE reaction = ? AND key = ?`,
      ).run(this.nowMs(), reaction, key);
      return true;
    });
  }

  skip(reaction: string, key: string): boolean {
    return inTransaction(this.db, () => {
      const row = this.stuckKey(reaction, key);
      if (!row) return false;
      let wakeAt = row.wake_at;
      if (row.attempting === 'wake') {
        wakeAt = null;
      } else {
        const head = this.headEvent(reaction, key);
        if (head) this.dequeue(reaction, head);
      }
      this.settleKey(reaction, key, row.state, wakeAt);
      return true;
    });
  }

  settle(reaction: string, key: string): number {
    const { registered } = this.registeredStep(reaction);
    return inTransaction(this.db, () => {
      this.queueNewEvents(registered);
      this.prepare(
        `UPDATE events_log SET settled_at = :now
           WHERE sequence IN (SELECT sequence FROM events_queue
               WHERE reaction = :reaction AND key = :key)
             AND NOT EXISTS (SELECT 1 FROM events_queue AS q
               WHERE q.sequence = events_log.sequence AND q.reaction <> :reaction)`,
      ).run({ now: this.nowMs(), reaction, key });
      const { changes } = this.prepare(
        'DELETE FROM events_queue WHERE reaction = ? AND key = ?',
      ).run(reaction, key);
      const row = this.keyRow(reaction, key);
      if (row) this.settleKey(reaction, key, row.state, row.wake_at);
      return Number(changes);
    });
  }

  forget(reaction: string): void {
    if (this.db.inTransaction) {
      throw new Error('forget() cannot be called inside a transaction.');
    }
    inTransaction(this.db, () => {
      // Another reaction may have finished with these events only recently.
      this.prepare(
        `UPDATE events_log SET settled_at = :now
           WHERE sequence IN
               (SELECT sequence FROM events_queue WHERE reaction = :reaction)
             AND NOT EXISTS (SELECT 1 FROM events_queue AS q
               WHERE q.sequence = events_log.sequence AND q.reaction <> :reaction)`,
      ).run({ now: this.nowMs(), reaction });
      for (const table of ['events_queue', 'events_keys']) {
        this.prepare(`DELETE FROM ${table} WHERE reaction = ?`).run(reaction);
      }
      this.prepare('DELETE FROM events_reactions WHERE name = ?').run(reaction);
    });
    this.reactions.delete(reaction);
  }

  prune({ topic, settledBefore }: PruneOptions): number {
    return inTransaction(this.db, () => {
      const { changes } = this.prepare(
        `DELETE FROM events_log
           WHERE topic = :topic
             AND COALESCE(settled_at, recorded_at) < :before
             AND NOT EXISTS (SELECT 1 FROM events_reactions AS r
               WHERE r.topic = events_log.topic
                 AND r.queued_through < events_log.sequence)
             AND NOT EXISTS (SELECT 1 FROM events_queue AS q
               WHERE q.sequence = events_log.sequence)`,
      ).run({ topic, before: settledBefore.getTime() });
      return Number(changes);
    });
  }

  /** Compiling a statement costs more than most of them take to run. */
  private prepare(sql: string): EventStatement {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private nowMs(): number {
    return this.clock().getTime();
  }

  private registeredStep(name: string): {
    registered: Registered;
    step: StepReaction;
  } {
    const registered = this.reactions.get(name);
    if (!registered || !('step' in registered.reaction)) {
      throw new Error(`No step named "${name}" is registered here.`);
    }
    return { registered, step: registered.reaction };
  }

  /** @returns undefined when this registration has been forgotten. */
  private hasNewEvents({ reaction, id }: Registered): boolean | undefined {
    const row = this.prepare(
      `SELECT EXISTS (SELECT 1 FROM events_log
           WHERE topic = ? AND sequence > queued_through) AS pending
         FROM events_reactions WHERE name = ? AND id = ?`,
    ).get(reaction.on, reaction.name, id) as
      | { pending: SqlInteger }
      | undefined;
    return row && Number(row.pending) === 1;
  }

  /**
   * Copy events recorded since the last call into this reaction's queue. SQLite
   * has one writer at a time, so a lower sequence can never appear later.
   */
  private queueNewEvents(registered: Registered): void {
    const { name, on } = registered.reaction;
    const hasNew = () => {
      const pending = this.hasNewEvents(registered);
      if (pending !== undefined) return pending;
      this.reactions.delete(name);
      throw new Error(
        `Reaction "${name}" was forgotten through another connection. Register it again to keep using it.`,
      );
    };
    if (!hasNew()) return;
    inTransaction(this.db, () => {
      // Another process may have queued them, or forgotten the reaction, since.
      if (!hasNew()) return;
      const unqueued = `FROM events_log WHERE topic = :topic AND sequence >
        (SELECT queued_through FROM events_reactions WHERE name = :name)`;
      const params = { name, topic: on };
      this.prepare(
        `INSERT INTO events_queue (reaction, key, sequence)
           SELECT :name, key, sequence ${unqueued}`,
      ).run(params);
      this.prepare(
        `INSERT OR IGNORE INTO events_keys (reaction, key)
           SELECT DISTINCT :name, key ${unqueued}`,
      ).run(params);
      this.prepare(
        `UPDATE events_reactions SET queued_through =
             (SELECT MAX(sequence) FROM events_log WHERE topic = :topic)
           WHERE name = :name`,
      ).run(params);
    });
  }

  /** Run ready steps until none is left. @returns how much of the limit is left. */
  private runSteps(limit: number, result: RunResult): number {
    let left = limit;
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const registered of [...this.reactions.values()]) {
        const { reaction } = registered;
        if (!('step' in reaction)) continue;
        this.queueNewEvents(registered);
        // Start with the keys an earlier call had no room for.
        if (registered.backlog.length > 0) progressed = true;
        else registered.backlog = this.readyKeys(registered).reverse();
        let key: string | undefined;
        while (left > 0 && (key = registered.backlog.pop()) !== undefined) {
          if (this.runStep(registered, reaction, key, result)) {
            left -= 1;
            progressed = true;
          }
        }
        if (registered.backlog.length > 0) {
          this.moveToBack(registered);
          return 0;
        }
      }
    }
    return left;
  }

  /** Claim one ready handoff, taking turns between reactions and keys. */
  private claimNextHandoff(): ClaimedHandoff | undefined {
    // The handoff started just before this one may have opened a transaction.
    if (this.db.inTransaction) throw new Error(OPEN_TRANSACTION);
    for (const registered of [...this.reactions.values()]) {
      const { reaction } = registered;
      if (!('run' in reaction)) continue;
      for (const refill of [false, true]) {
        if (refill) {
          this.queueNewEvents(registered);
          registered.backlog = this.readyKeys(registered).reverse();
        }
        let key: string | undefined;
        while ((key = registered.backlog.pop()) !== undefined) {
          const claimed = this.claimHandoff(registered, reaction, key);
          if (!claimed) continue;
          this.moveToBack(registered);
          return claimed;
        }
      }
    }
    return undefined;
  }

  private moveToBack(registered: Registered): void {
    this.reactions.delete(registered.reaction.name);
    this.reactions.set(registered.reaction.name, registered);
  }

  private readyKeys(registered: Registered): string[] {
    const rows = this.prepare(
      `SELECT key FROM events_keys AS k
         WHERE reaction = :reaction AND ${READY} ORDER BY key`,
    ).all(readyParams(registered, this.nowMs())) as {
      key: string;
    }[];
    return rows.map((row) => row.key);
  }

  private isReadyNow(): boolean {
    const next = this.nextRunAt();
    return next !== undefined && next.getTime() <= this.nowMs();
  }

  /** Read a key under the writer lock, if it is still ready. */
  private readyKey(
    registered: Registered,
    key: string,
    now: number,
  ): KeyRow | undefined {
    return this.prepare(
      `SELECT * FROM events_keys AS k
         WHERE reaction = :reaction AND key = :key AND ${READY}`,
    ).get({ ...readyParams(registered, now), key }) as KeyRow | undefined;
  }

  /** @returns whether an attempt was made. */
  private runStep(
    registered: Registered,
    reaction: StepReaction,
    key: string,
    result: RunResult,
  ): boolean {
    let tried: { row: KeyRow; cause: StepCause } | undefined;
    try {
      inTransaction(this.db, () => {
        const now = this.nowMs();
        const row = this.readyKey(registered, key, now);
        if (!row) return;
        const cause = this.causeOf(reaction, key, row, now);
        if (!cause) return;
        tried = { row, cause };
        // The step gets its own copies, since it may change a Date in place.
        const outcome =
          this.callStep(reaction, {
            key,
            cause: structuredClone(cause),
            state: row.state === null ? undefined : JSON.parse(row.state),
            now: new Date(now),
          }) ?? {};
        // SQLite ends the transaction itself after some errors, and the step may
        // have caught one. Saving the outcome now would not be atomic.
        if (!this.db.inTransaction) {
          throw new Error(ENDED_TRANSACTION);
        }
        if (isThenable(outcome)) {
          outcome.then(undefined, () => undefined);
          throw new TypeError(
            `Step "${reaction.name}" returned a promise. A step must be synchronous.`,
          );
        }
        const { wakeAt } = outcome;
        if (wakeAt !== undefined && !(wakeAt.getTime() > now)) {
          throw new RangeError(
            `Step "${reaction.name}" asked to wake at a time that is not after now.`,
          );
        }
        for (const event of outcome.emit ?? []) this.append(event);
        if (cause.kind === 'event') {
          this.dequeue(reaction.name, cause.event);
        }
        this.settleKey(
          reaction.name,
          key,
          outcome.state === undefined
            ? null
            : encode(outcome.state, 'Step state'),
          wakeAt?.getTime() ?? null,
        );
      });
    } catch (error) {
      // Without a cause the step never ran: the database itself failed.
      if (!tried) throw error;
      try {
        this.recordStepFailure(reaction, registered.timing, key, tried, error);
      } catch (recordError) {
        throw new AggregateError(
          [error, recordError],
          `${errorText(error)} Recording the failed attempt also failed: ${errorText(recordError)}`,
          { cause: recordError },
        );
      }
      result.errors.push({ reaction: reaction.name, key, error });
      return true;
    }
    if (!tried) return false;
    result.handled += 1;
    return true;
  }

  private callStep(
    reaction: StepReaction,
    input: StepInput,
  ): StepResult | undefined {
    this.stepping = true;
    try {
      return reaction.step(input);
    } finally {
      this.stepping = false;
    }
  }

  private causeOf(
    reaction: Reaction,
    key: string,
    row: KeyRow,
    now: number,
  ): StepCause | undefined {
    const wakeAt = row.wake_at === null ? undefined : Number(row.wake_at);
    // A due wake goes before a waiting event: it was promised for earlier.
    const wake =
      row.attempting === 'wake' ||
      (row.attempting === null && wakeAt !== undefined && wakeAt <= now);
    if (wake && wakeAt !== undefined) {
      return { kind: 'wake', dueAt: new Date(wakeAt) };
    }
    const event = this.headEvent(reaction.name, key);
    return event && { kind: 'event', event };
  }

  private recordStepFailure(
    reaction: StepReaction,
    timing: Timing,
    key: string,
    tried: { row: KeyRow; cause: StepCause },
    error: unknown,
  ): void {
    inTransaction(this.db, () => {
      const now = this.nowMs();
      // Another process may have handled the key since the rollback.
      const row = this.keyRow(reaction.name, key);
      if (
        Number(row?.attempts) !== Number(tried.row.attempts) ||
        (tried.cause.kind === 'event' &&
          this.headEvent(reaction.name, key)?.id !== tried.cause.event.id) ||
        (tried.cause.kind === 'wake' &&
          Number(row?.wake_at) !== tried.cause.dueAt.getTime())
      ) {
        return;
      }
      this.failAttempt(
        reaction.name,
        key,
        tried.cause.kind,
        Number(tried.row.attempts) + 1,
        timing,
        now,
        error,
      );
    });
  }

  private failAttempt(
    reaction: string,
    key: string,
    attempting: StepCause['kind'],
    attempts: number,
    timing: Timing,
    now: number,
    error: unknown,
  ): void {
    const failed = attempts >= timing.maxAttempts;
    this.prepare(
      `UPDATE events_keys SET attempting = ?, attempts = ?, last_error = ?,
           next_attempt_at = ?, attempted_at = ?, failed = ?, lease_token = NULL,
             lease_until = NULL, lease_ms = NULL
         WHERE reaction = ? AND key = ?`,
    ).run(
      attempting,
      attempts,
      errorText(error),
      failed ? null : now + timing.delayMs(attempts),
      now,
      failed ? 1 : 0,
      reaction,
      key,
    );
  }

  /**
   * Count the attempt before making it, so a runnable that kills its process
   * every time still runs out of attempts.
   */
  private claimHandoff(
    registered: Registered,
    reaction: HandoffReaction,
    key: string,
  ): ClaimedHandoff | undefined {
    const { timing } = registered;
    return inTransaction(this.db, () => {
      const now = this.nowMs();
      const row = this.readyKey(registered, key, now);
      const event = row && this.headEvent(reaction.name, key);
      if (!event) return undefined;
      const attempts = Number(row.attempts);
      const lost = row.lease_token !== null;
      if (lost && attempts >= timing.maxAttempts) {
        this.failAttempt(
          reaction.name,
          key,
          'event',
          attempts,
          timing,
          now,
          new Error(LOST_ATTEMPT),
        );
        return undefined;
      }
      const token = randomUUID();
      this.prepare(
        `UPDATE events_keys SET attempting = 'event', attempts = ?,
             last_error = ?, next_attempt_at = NULL, lease_token = ?,
             lease_until = ?, lease_ms = ?
           WHERE reaction = ? AND key = ?`,
      ).run(
        attempts + 1,
        lost ? LOST_ATTEMPT : row.last_error,
        token,
        now + timing.leaseMs,
        timing.leaseMs,
        reaction.name,
        key,
      );
      return { reaction, timing, event, attempt: attempts + 1, token };
    });
  }

  private async performHandoff(
    { reaction, timing, event, attempt, token }: ClaimedHandoff,
    result: RunResult,
  ): Promise<void> {
    let failure: { error: unknown } | undefined;
    try {
      await withinLease(
        reaction.run(structuredClone(event), {
          deliveryId: `${reaction.name}:${event.id}`,
          attempt,
        }),
        timing.leaseMs,
      );
    } catch (error) {
      failure = { error };
    }
    // Saving inside someone else's transaction could be rolled back with it.
    // The lease runs out instead, and the event is handed off again.
    if (this.db.inTransaction) throw new Error(OPEN_TRANSACTION);
    inTransaction(this.db, () => {
      const row = this.keyRow(reaction.name, event.key);
      // The lease ran out and a later attempt owns the event now.
      if (row?.lease_token !== token) return;
      if (failure) {
        this.failAttempt(
          reaction.name,
          event.key,
          'event',
          attempt,
          timing,
          this.nowMs(),
          failure.error,
        );
      } else {
        this.dequeue(reaction.name, event);
        this.settleKey(reaction.name, event.key, null, null);
      }
    });
    if (failure) {
      result.errors.push({
        reaction: reaction.name,
        key: event.key,
        error: failure.error,
      });
    } else {
      result.handled += 1;
    }
  }

  private keyRow(reaction: string, key: string): KeyRow | undefined {
    return this.prepare(
      'SELECT * FROM events_keys WHERE reaction = ? AND key = ?',
    ).get(reaction, key) as KeyRow | undefined;
  }

  /** A key held up by a failure, unless an attempt is in progress. */
  private stuckKey(reaction: string, key: string): KeyRow | undefined {
    const row = this.keyRow(reaction, key);
    if (typeof row?.last_error !== 'string') return undefined;
    const { leased } = this.prepare(
      `SELECT COALESCE(${LEASED}, 0) AS leased FROM events_keys
         WHERE reaction = :reaction AND key = :key`,
    ).get({ reaction, key, now: this.nowMs() }) as { leased: SqlInteger };
    return Number(leased) === 1 ? undefined : row;
  }

  private headEvent(reaction: string, key: string): EventRecord | undefined {
    const row = this.prepare(
      `SELECT l.* FROM events_queue AS q JOIN events_log AS l USING (sequence)
         WHERE q.reaction = ? AND q.key = ? ORDER BY q.sequence LIMIT 1`,
    ).get(reaction, key) as EventRow | undefined;
    return row && toEvent(row);
  }

  private dequeue(reaction: string, event: EventRecord): void {
    this.prepare(
      'DELETE FROM events_queue WHERE reaction = ? AND key = ? AND sequence = ?',
    ).run(reaction, event.key, event.sequence);
    this.prepare(
      `UPDATE events_log SET settled_at = ? WHERE sequence = ?
           AND NOT EXISTS (SELECT 1 FROM events_queue WHERE sequence = ?)`,
    ).run(this.nowMs(), event.sequence, event.sequence);
  }

  /** Save what a key carries forward and clear its attempt. Drop an idle key. */
  private settleKey(
    reaction: string,
    key: string,
    state: string | null,
    wakeAt: SqlInteger | null,
  ): void {
    if (state === null && wakeAt === null && !this.headEvent(reaction, key)) {
      this.prepare(
        'DELETE FROM events_keys WHERE reaction = ? AND key = ?',
      ).run(reaction, key);
      return;
    }
    this.prepare(
      `UPDATE events_keys SET state = ?, wake_at = ?, attempting = NULL,
           attempts = 0, last_error = NULL, next_attempt_at = NULL, attempted_at = NULL, failed = 0,
           lease_token = NULL,
             lease_until = NULL, lease_ms = NULL
         WHERE reaction = ? AND key = ?`,
    ).run(state, wakeAt, reaction, key);
  }
}

const QUEUED =
  'SELECT 1 FROM events_queue AS q WHERE q.reaction = k.reaction AND q.key = k.key';

/**
 * A lease in force. One that ends more than twice its own length ahead means
 * the system clock moved back a long way, so it is ignored. A small correction
 * must not end the lease of an attempt that is still running.
 */
const LEASED = '(lease_until > :now AND lease_until <= :now + 2 * lease_ms)';

/**
 * A stored retry time further ahead than it could have been set means the
 * system clock moved back, so it is ignored. `defer` can set a long delay.
 */
const CLOCK_MOVED_BACK = `(next_attempt_at IS NULL OR next_attempt_at
  > :now + MAX(:delay, next_attempt_at - COALESCE(attempted_at, next_attempt_at)))`;

/** A key that can run now. */
const READY = `failed = 0
  AND EXISTS (SELECT 1 FROM events_reactions WHERE name = :reaction AND id = :id)
  AND (lease_until IS NULL OR NOT ${LEASED})
  AND CASE WHEN attempting IS NOT NULL
    THEN next_attempt_at <= :now OR ${CLOCK_MOVED_BACK}
    ELSE wake_at <= :now OR EXISTS (${QUEUED}) END`;

function readyParams({ reaction, timing, id }: Registered, now: number) {
  return { reaction: reaction.name, id, now, delay: timing.maxDelayMs };
}

/** Stop waiting when the lease ends, so a stuck runnable cannot hold up `run`. */
async function withinLease(
  attempt: Promise<void> | void,
  leaseMs: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const lost = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => {
        reject(new Error(LOST_ATTEMPT));
      },
      Math.min(leaseMs, MAX_TIMER_MS),
    );
  });
  try {
    await Promise.race([attempt, lost]);
  } finally {
    clearTimeout(timer);
  }
}

function toEvent(row: EventRow): EventRecord {
  return {
    id: row.id,
    sequence: Number(row.sequence),
    topic: row.topic,
    key: row.key,
    data: JSON.parse(row.data),
    recordedAt: new Date(Number(row.recorded_at)),
  };
}

function encode(value: unknown, what: string): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value) as string | undefined;
  } catch (cause) {
    throw new EventDataError(`${what} cannot be stored as JSON.`, { cause });
  }
  if (json === undefined) {
    throw new EventDataError(`${what} cannot be stored as JSON.`);
  }
  return json;
}

/** The same JSON with sorted object keys, for comparing content. */
function canonical(json: string): string {
  return JSON.stringify(JSON.parse(json), (_key, value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : value,
  );
}

/** SQLite would replace a lone surrogate, so two different keys could merge. */
function requireText(value: string, what: string): void {
  if (value === '' || /\p{Surrogate}/u.test(value)) {
    throw new EventDataError(`The ${what} must be non-empty, valid Unicode.`);
  }
}

function retryTiming(retry: RetryPolicy = {}): Omit<Timing, 'leaseMs'> {
  const maxAttempts = positiveInteger(retry.maxAttempts ?? 8, 'maxAttempts');
  if (retry.delaysMs) {
    const delays = retry.delaysMs.map((ms) => positiveInteger(ms, 'delaysMs'));
    const last = delays.at(-1);
    if (last === undefined) throw new RangeError('delaysMs must not be empty.');
    return {
      maxAttempts,
      delayMs: (attempts) => delays[attempts - 1] ?? last,
      maxDelayMs: Math.max(...delays),
    };
  }
  const initial = positiveInteger(
    retry.initialDelayMs ?? 1_000,
    'initialDelayMs',
  );
  const maxDelayMs = positiveInteger(retry.maxDelayMs ?? 300_000, 'maxDelayMs');
  return {
    maxAttempts,
    delayMs: (attempts) => Math.min(maxDelayMs, initial * 2 ** (attempts - 1)),
    maxDelayMs,
  };
}

function positiveInteger(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${what} must be a positive integer.`);
  }
  return value;
}

function isThenable(value: object): value is PromiseLike<unknown> {
  return 'then' in value && typeof value.then === 'function';
}

function errorText(error: unknown): string {
  let text: string;
  try {
    text = String(error instanceof Error ? error.message : error);
  } catch {
    text = 'Unknown error';
  }
  return text.slice(0, MAX_ERROR_LENGTH) || 'Unknown error';
}
