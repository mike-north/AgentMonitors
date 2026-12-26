import { randomUUID } from 'node:crypto';
import { inTransaction, migrate } from './database.js';
import {
  EventConflictError,
  EventDataError,
  type AppendResult,
  type BlockedKey,
  type EventDatabase,
  type EventInput,
  type EventRecord,
  type Events,
  type EventsOptions,
  type HandoffReaction,
  type PruneOptions,
  type Reaction,
  type RunResult,
  type StepCause,
  type StepReaction,
} from './types.js';

const MAX_ERROR_LENGTH = 2_000;
const LOST_ATTEMPT =
  'The last attempt did not finish: its process stopped or it outlasted its lease.';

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
  failed: SqlInteger;
  lease_token: string | null;
  lease_until: SqlInteger | null;
}

interface Timing {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  leaseMs: number;
}

interface Registered {
  reaction: Reaction;
  timing: Timing;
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
    requireText(input.topic, 'topic');
    requireText(input.key, 'key');
    if (input.dedupeKey !== undefined) {
      requireText(input.dedupeKey, 'dedupeKey');
    }
    const data = encode(input.data, 'Event data');
    return inTransaction(this.db, () => {
      if (input.dedupeKey !== undefined) {
        const existing = this.db
          .prepare(
            'SELECT * FROM events_log WHERE topic = ? AND dedupe_key = ?',
          )
          .get(input.topic, input.dedupeKey) as EventRow | undefined;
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
      this.db
        .prepare(
          `INSERT INTO events_log (id, topic, key, data, dedupe_key, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.topic,
          input.key,
          data,
          input.dedupeKey ?? null,
          this.nowMs(),
        );
      const row = this.db
        .prepare('SELECT * FROM events_log WHERE id = ?')
        .get(id) as EventRow;
      return { event: toEvent(row), duplicate: false };
    });
  }

  react(reaction: Reaction): void {
    requireText(reaction.name, 'reaction name');
    requireText(reaction.on, 'topic');
    if (this.reactions.has(reaction.name)) {
      throw new Error(`Reaction "${reaction.name}" is already registered.`);
    }
    const timing: Timing = {
      maxAttempts: positiveInteger(
        reaction.retry?.maxAttempts ?? 8,
        'maxAttempts',
      ),
      initialDelayMs: positiveInteger(
        reaction.retry?.initialDelayMs ?? 1_000,
        'initialDelayMs',
      ),
      maxDelayMs: positiveInteger(
        reaction.retry?.maxDelayMs ?? 300_000,
        'maxDelayMs',
      ),
      leaseMs: positiveInteger(
        ('run' in reaction ? reaction.leaseMs : undefined) ?? 60_000,
        'leaseMs',
      ),
    };
    inTransaction(this.db, () => {
      const existing = this.db
        .prepare('SELECT topic FROM events_reactions WHERE name = ?')
        .get(reaction.name) as { topic: string } | undefined;
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO events_reactions (name, topic, queued_through)
             SELECT ?, ?, COALESCE(MAX(sequence), 0) FROM events_log`,
          )
          .run(reaction.name, reaction.on);
      } else if (existing.topic !== reaction.on) {
        throw new Error(
          `Reaction "${reaction.name}" is recorded on topic "${existing.topic}", not "${reaction.on}". Use a new name, or forget the old reaction first.`,
        );
      }
    });
    this.reactions.set(reaction.name, { reaction, timing });
  }

  async run(): Promise<RunResult> {
    if (this.db.inTransaction) {
      throw new Error('run() cannot be called inside a transaction.');
    }
    const result: RunResult = { handled: 0, errors: [], more: false };
    let budget = this.runLimit;

    for (;;) {
      let progressed = false;

      // Steps first, so a slow handoff cannot delay the work that precedes it.
      for (const registered of this.reactions.values()) {
        const { reaction } = registered;
        if (!('step' in reaction)) continue;
        this.queueNewEvents(reaction);
        for (const key of this.readyKeys(registered)) {
          if (budget === 0) return { ...result, more: true };
          if (this.runStep(reaction, registered.timing, key, result)) {
            budget -= 1;
            progressed = true;
          }
        }
      }
      if (progressed) continue;

      const claimed: ClaimedHandoff[] = [];
      for (const registered of this.reactions.values()) {
        const { reaction } = registered;
        if (!('run' in reaction)) continue;
        this.queueNewEvents(reaction);
        for (const key of this.readyKeys(registered)) {
          if (claimed.length === this.handoffConcurrency) break;
          if (budget === 0) break;
          const handoff = this.claimHandoff(reaction, registered.timing, key);
          if (!handoff) continue;
          claimed.push(handoff);
          budget -= 1;
        }
      }
      if (claimed.length === 0) {
        return { ...result, more: budget === 0 && this.isReadyNow() };
      }
      // Wait for all of them even if saving one outcome fails, so no runnable
      // outlives this call.
      const outcomes = await Promise.allSettled(
        claimed.map((handoff) => this.performHandoff(handoff, result)),
      );
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') throw outcome.reason;
      }
    }
  }

  nextRunAt(): Date | undefined {
    const now = this.nowMs();
    let earliest: number | undefined;
    for (const { reaction, timing } of this.reactions.values()) {
      const unqueued = this.db
        .prepare(
          `SELECT 1 FROM events_log
           WHERE topic = ? AND sequence >
             (SELECT queued_through FROM events_reactions WHERE name = ?)
           LIMIT 1`,
        )
        .get(reaction.on, reaction.name);
      if (unqueued) return new Date(now);
      const row = this.db
        .prepare(
          `SELECT MIN(CASE
             WHEN lease_until > :now AND lease_until <= :now + :lease THEN lease_until
             WHEN attempting IS NOT NULL THEN
               CASE WHEN next_attempt_at <= :now + :delay THEN next_attempt_at ELSE :now END
             WHEN EXISTS (${QUEUED}) THEN :now
             ELSE wake_at
           END) AS at
           FROM events_keys AS k WHERE reaction = :reaction AND failed = 0`,
        )
        .get({
          now,
          lease: timing.leaseMs,
          delay: timing.maxDelayMs,
          reaction: reaction.name,
        }) as { at: SqlInteger | null };
      if (row.at === null) continue;
      earliest = Math.min(earliest ?? Infinity, Math.max(now, Number(row.at)));
    }
    return earliest === undefined ? undefined : new Date(earliest);
  }

  blocked(): BlockedKey[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM events_keys WHERE last_error IS NOT NULL
         ORDER BY reaction, key`,
      )
      .all() as (KeyRow & { reaction: string; key: string })[];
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
      this.db
        .prepare(
          `UPDATE events_keys SET attempts = 0, next_attempt_at = NULL,
             failed = 0, lease_token = NULL, lease_until = NULL
           WHERE reaction = ? AND key = ?`,
        )
        .run(reaction, key);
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

  forget(reaction: string): void {
    inTransaction(this.db, () => {
      for (const table of ['events_queue', 'events_keys']) {
        this.db
          .prepare(`DELETE FROM ${table} WHERE reaction = ?`)
          .run(reaction);
      }
      this.db
        .prepare('DELETE FROM events_reactions WHERE name = ?')
        .run(reaction);
    });
    this.reactions.delete(reaction);
  }

  prune({ topic, settledBefore }: PruneOptions): number {
    return inTransaction(this.db, () => {
      const { changes } = this.db
        .prepare(
          `DELETE FROM events_log
           WHERE topic = :topic
             AND COALESCE(settled_at, recorded_at) < :before
             AND NOT EXISTS (SELECT 1 FROM events_reactions AS r
               WHERE r.topic = events_log.topic
                 AND r.queued_through < events_log.sequence)
             AND NOT EXISTS (SELECT 1 FROM events_queue AS q
               WHERE q.sequence = events_log.sequence)`,
        )
        .run({ topic, before: settledBefore.getTime() });
      return Number(changes);
    });
  }

  private nowMs(): number {
    return this.clock().getTime();
  }

  /**
   * Copy events recorded since the last call into this reaction's queue. SQLite
   * has one writer at a time, so a lower sequence can never appear later.
   */
  private queueNewEvents({ name, on }: Reaction): void {
    const pending = this.db
      .prepare(
        `SELECT 1 FROM events_log WHERE topic = ? AND sequence >
           (SELECT queued_through FROM events_reactions WHERE name = ?) LIMIT 1`,
      )
      .get(on, name);
    if (!pending) return;
    inTransaction(this.db, () => {
      const unqueued = `FROM events_log WHERE topic = :topic AND sequence >
        (SELECT queued_through FROM events_reactions WHERE name = :name)`;
      const params = { name, topic: on };
      this.db
        .prepare(
          `INSERT INTO events_queue (reaction, key, sequence)
           SELECT :name, key, sequence ${unqueued}`,
        )
        .run(params);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO events_keys (reaction, key)
           SELECT DISTINCT :name, key ${unqueued}`,
        )
        .run(params);
      this.db
        .prepare(
          `UPDATE events_reactions SET queued_through =
             (SELECT MAX(sequence) FROM events_log WHERE topic = :topic)
           WHERE name = :name`,
        )
        .run(params);
    });
  }

  private readyKeys(registered: Registered): string[] {
    const { reaction, timing } = registered;
    const rows = this.db
      .prepare(
        `SELECT key FROM events_keys AS k
         WHERE reaction = :reaction AND ${READY} ORDER BY key`,
      )
      .all(readyParams(reaction.name, timing, this.nowMs())) as {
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
    reaction: Reaction,
    timing: Timing,
    key: string,
    now: number,
  ): KeyRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM events_keys AS k
         WHERE reaction = :reaction AND key = :key AND ${READY}`,
      )
      .get({ ...readyParams(reaction.name, timing, now), key }) as
      | KeyRow
      | undefined;
  }

  /** @returns whether an attempt was made. */
  private runStep(
    reaction: StepReaction,
    timing: Timing,
    key: string,
    result: RunResult,
  ): boolean {
    let tried: { row: KeyRow; cause: StepCause } | undefined;
    try {
      inTransaction(this.db, () => {
        const now = this.clock();
        const row = this.readyKey(reaction, timing, key, now.getTime());
        if (!row) return;
        const cause = this.causeOf(reaction, key, row, now.getTime());
        if (!cause) return;
        tried = { row, cause };
        const outcome =
          reaction.step({
            key,
            cause,
            state: row.state === null ? undefined : JSON.parse(row.state),
            now,
          }) ?? {};
        if (isThenable(outcome)) {
          outcome.then(undefined, () => undefined);
          throw new TypeError(
            `Step "${reaction.name}" returned a promise. A step must be synchronous.`,
          );
        }
        const { wakeAt } = outcome;
        if (wakeAt !== undefined && !(wakeAt.getTime() > now.getTime())) {
          throw new RangeError(
            `Step "${reaction.name}" asked to wake at a time that is not after now.`,
          );
        }
        for (const event of outcome.emit ?? []) this.append(event);
        if (cause.kind === 'event') this.dequeue(reaction.name, cause.event);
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
      this.recordStepFailure(reaction, timing, key, tried, error);
      result.errors.push({ reaction: reaction.name, key, error });
      return true;
    }
    if (!tried) return false;
    result.handled += 1;
    return true;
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
    const delay = Math.min(
      timing.maxDelayMs,
      timing.initialDelayMs * 2 ** (attempts - 1),
    );
    this.db
      .prepare(
        `UPDATE events_keys SET attempting = ?, attempts = ?, last_error = ?,
           next_attempt_at = ?, failed = ?, lease_token = NULL, lease_until = NULL
         WHERE reaction = ? AND key = ?`,
      )
      .run(
        attempting,
        attempts,
        errorText(error),
        failed ? null : now + delay,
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
    reaction: HandoffReaction,
    timing: Timing,
    key: string,
  ): ClaimedHandoff | undefined {
    return inTransaction(this.db, () => {
      const now = this.nowMs();
      const row = this.readyKey(reaction, timing, key, now);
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
      this.db
        .prepare(
          `UPDATE events_keys SET attempting = 'event', attempts = ?,
             last_error = ?, next_attempt_at = NULL, lease_token = ?, lease_until = ?
           WHERE reaction = ? AND key = ?`,
        )
        .run(
          attempts + 1,
          lost ? LOST_ATTEMPT : row.last_error,
          token,
          now + timing.leaseMs,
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
      await reaction.run(event, {
        deliveryId: `${reaction.name}:${event.id}`,
        attempt,
      });
    } catch (error) {
      failure = { error };
    }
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
    return this.db
      .prepare('SELECT * FROM events_keys WHERE reaction = ? AND key = ?')
      .get(reaction, key) as KeyRow | undefined;
  }

  /** A key held up by a failure, unless an attempt is in progress. */
  private stuckKey(reaction: string, key: string): KeyRow | undefined {
    const row = this.keyRow(reaction, key);
    if (typeof row?.last_error !== 'string') return undefined;
    const leased =
      row.lease_until !== null && Number(row.lease_until) > this.nowMs();
    return leased ? undefined : row;
  }

  private headEvent(reaction: string, key: string): EventRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT l.* FROM events_queue AS q JOIN events_log AS l USING (sequence)
         WHERE q.reaction = ? AND q.key = ? ORDER BY q.sequence LIMIT 1`,
      )
      .get(reaction, key) as EventRow | undefined;
    return row && toEvent(row);
  }

  private dequeue(reaction: string, event: EventRecord): void {
    this.db
      .prepare(
        'DELETE FROM events_queue WHERE reaction = ? AND key = ? AND sequence = ?',
      )
      .run(reaction, event.key, event.sequence);
    this.db
      .prepare(
        `UPDATE events_log SET settled_at = ? WHERE sequence = ?
           AND NOT EXISTS (SELECT 1 FROM events_queue WHERE sequence = ?)`,
      )
      .run(this.nowMs(), event.sequence, event.sequence);
  }

  /** Save what a key carries forward and clear its attempt. Drop an idle key. */
  private settleKey(
    reaction: string,
    key: string,
    state: string | null,
    wakeAt: SqlInteger | null,
  ): void {
    if (state === null && wakeAt === null && !this.headEvent(reaction, key)) {
      this.db
        .prepare('DELETE FROM events_keys WHERE reaction = ? AND key = ?')
        .run(reaction, key);
      return;
    }
    this.db
      .prepare(
        `UPDATE events_keys SET state = ?, wake_at = ?, attempting = NULL,
           attempts = 0, last_error = NULL, next_attempt_at = NULL, failed = 0,
           lease_token = NULL, lease_until = NULL
         WHERE reaction = ? AND key = ?`,
      )
      .run(state, wakeAt, reaction, key);
  }
}

const QUEUED =
  'SELECT 1 FROM events_queue AS q WHERE q.reaction = k.reaction AND q.key = k.key';

/**
 * A key that can run now. A stored lease or retry time further ahead than it
 * could have been set means the system clock moved back, so it is ignored.
 */
const READY = `failed = 0
  AND (lease_until IS NULL OR lease_until <= :now OR lease_until > :now + :lease)
  AND CASE WHEN attempting IS NOT NULL
    THEN next_attempt_at IS NULL OR next_attempt_at <= :now
      OR next_attempt_at > :now + :delay
    ELSE wake_at <= :now OR EXISTS (${QUEUED}) END`;

function readyParams(reaction: string, timing: Timing, now: number) {
  return { reaction, now, lease: timing.leaseMs, delay: timing.maxDelayMs };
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
    text = error instanceof Error ? error.message : String(error);
  } catch {
    text = 'Unknown error';
  }
  return text.slice(0, MAX_ERROR_LENGTH) || 'Unknown error';
}
