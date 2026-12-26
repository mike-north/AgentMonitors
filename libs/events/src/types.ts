/** The result of a write, as SQLite drivers report it. @public */
export interface EventStatement {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/**
 * The part of an open SQLite connection this package uses. A `better-sqlite3`
 * `Database` satisfies it. The caller owns the connection, its pragmas and its
 * file permissions, and closes it.
 * @public
 */
export interface EventDatabase {
  readonly inTransaction: boolean;
  exec(sql: string): unknown;
  prepare(sql: string): EventStatement;
}

/** An event to record. @public */
export interface EventInput {
  /** What kind of event this is. Reactions subscribe to one topic. */
  topic: string;
  /** What the event is about. Events with one key are handled in order. */
  key: string;
  /** Any value `JSON.stringify` can encode. It is stored as that JSON. */
  data: unknown;
  /** Makes recording idempotent: one event per topic and dedupe key. */
  dedupeKey?: string;
}

/** A recorded event. @public */
export interface EventRecord {
  id: string;
  /** Position in recording order, across all topics. */
  sequence: number;
  topic: string;
  key: string;
  data: unknown;
  recordedAt: Date;
}

/** @public */
export interface AppendResult {
  event: EventRecord;
  /** True when the dedupe key was already recorded with the same content. */
  duplicate: boolean;
}

/** Why a step is running. @public */
export type StepCause =
  | { kind: 'event'; event: EventRecord }
  | { kind: 'wake'; dueAt: Date };

/** @public */
export interface StepInput {
  key: string;
  cause: StepCause;
  /** What the previous step for this key returned as `state`. */
  state: unknown;
  now: Date;
}

/**
 * What a step decided. It replaces the key's saved state and wake time, so an
 * omitted `state` or `wakeAt` clears it.
 * @public
 */
export interface StepResult {
  state?: unknown;
  /** Events to record in the same transaction. */
  emit?: EventInput[];
  /** When to run this step again without a new event. Must be after `now`. */
  wakeAt?: Date;
}

/** @public */
export interface RetryPolicy {
  /** Attempts before the key is blocked for good. Default 8. */
  maxAttempts?: number;
  /** Delay after the first failure. It doubles each time. Default 1 second. */
  initialDelayMs?: number;
  /** Longest delay. Default 5 minutes. */
  maxDelayMs?: number;
  /** The exact delay after each failure, instead of doubling. The last repeats. */
  delaysMs?: readonly number[];
}

/**
 * A reaction that decides or records something in the same database. It runs
 * synchronously inside the transaction that marks its event handled, so its
 * result is saved exactly once.
 * @public
 */
export interface StepReaction {
  /** Durable identity. Renaming a reaction makes a new one. */
  name: string;
  on: string;
  step: (input: StepInput) => StepResult | undefined;
  retry?: RetryPolicy;
}

/** @public */
export interface Handoff {
  /** The same on every attempt for this event and reaction. */
  deliveryId: string;
  /** 1 on the first attempt. */
  attempt: number;
}

/**
 * A reaction that starts something outside the database. It is called at least
 * once per event. Returning accepts the event. Throwing retries it later.
 * @public
 */
export interface HandoffReaction {
  /** Durable identity. Renaming a reaction makes a new one. */
  name: string;
  on: string;
  run: (event: EventRecord, handoff: Handoff) => Promise<void> | void;
  retry?: RetryPolicy;
  /**
   * How long an attempt may take before it counts as lost and may be repeated.
   * Default 1 minute.
   */
  leaseMs?: number;
}

/** @public */
export type Reaction = StepReaction | HandoffReaction;

/** A key whose reaction failed. Later events for the key wait behind it. @public */
export interface BlockedKey {
  reaction: string;
  key: string;
  /** `retrying` will run again by itself. `failed` needs `retry` or `skip`. */
  status: 'retrying' | 'failed';
  attempts: number;
  lastError: string;
  /** Absent for `failed`, and when the key is ready now. */
  nextAttemptAt?: Date;
}

/** An event a reaction has not handled yet, without its data. @public */
export interface PendingEvent {
  id: string;
  key: string;
  sequence: number;
  recordedAt: Date;
  /** Size of the stored data in UTF-8 bytes. */
  bytes: number;
  /**
   * `waiting` has not been tried, or waits behind an earlier event. The others
   * are as in {@link BlockedKey}, and only a key's first event has them.
   */
  status: 'waiting' | BlockedKey['status'];
  /** Failed attempts so far, or since the last `retry`. */
  attempts: number;
  lastError?: string;
  nextAttemptAt?: Date;
  /** When it last failed, or was deferred or retried. */
  attemptedAt?: Date;
}

/** @public */
export interface PendingOptions {
  key?: string;
  /** Only this event. */
  id?: string;
  limit?: number;
}

/** @public */
export interface DeferOptions {
  /** Do not try the key's next event before this time. */
  until: Date;
  /** Why, shown as the key's `lastError`. */
  reason: string;
}

/** What `runKey` did. @public */
export type KeyResult = { handled: true } | { handled: false; error: unknown };

/** @public */
export interface RunResult {
  /** Steps and handoffs that succeeded. */
  handled: number;
  /** Attempts that failed. Each is retried later or left as `failed`. */
  errors: { reaction: string; key: string; error: unknown }[];
  /** True when the call stopped at its limit with work still ready. */
  more: boolean;
}

/** @public */
export interface PruneOptions {
  topic: string;
  /** Remove events whose last reaction finished before this time. */
  settledBefore: Date;
}

/** @public */
export interface EventsOptions {
  /** The current time. Default `() => new Date()`. */
  clock?: () => Date;
  /** Most steps, and most handoffs, one `run` call performs. Default 10,000. */
  runLimit?: number;
  /** Most handoffs in progress at once in one `run` call. Default 8. */
  handoffConcurrency?: number;
}

/** @public */
export interface Events {
  /**
   * Record an event. Inside a transaction the caller already opened on this
   * connection, it commits or rolls back with that transaction.
   * @throws EventConflictError if the dedupe key holds different content.
   * @throws EventDataError if the event cannot be stored.
   */
  append(input: EventInput): AppendResult;
  /**
   * Register a reaction. The first registration of a name is durable and
   * starts with the next event recorded. Register again after each restart.
   * Not allowed inside a transaction.
   */
  react(reaction: Reaction): void;
  /**
   * Run every ready step and handoff until none is left, and wait for the
   * handoffs this call started, each for its lease at most. The caller decides
   * when to call it. Rejects if a transaction is open on the connection, or if
   * another connection forgot a reaction registered here.
   */
  run(): Promise<RunResult>;
  /**
   * When `run` next has something to do, for the reactions registered here.
   * Undefined means not until another event is recorded.
   */
  nextRunAt(): Date | undefined;
  /**
   * Run a step once for one key, now, even if its retry time has not come. Works
   * inside a transaction the caller opened. Undefined means there was nothing to
   * run: no event, or the key is `failed` and needs `retry` or `skip`.
   */
  runKey(reaction: string, key: string): KeyResult | undefined;
  /**
   * Hold a step's key back without counting an attempt, such as when the caller
   * just tried the work itself. False if no event is pending for the key, or the
   * key is `failed`.
   */
  defer(reaction: string, key: string, options: DeferOptions): boolean;
  /** One event with its data, unless it was pruned. */
  get(eventId: string): EventRecord | undefined;
  /** Events a reaction has not handled, in recording order. */
  pending(reaction: string, options?: PendingOptions): PendingEvent[];
  /** Keys held up by a failure. */
  blocked(): BlockedKey[];
  /** Make a blocked key ready now, with a fresh set of attempts. */
  retry(reaction: string, key: string): boolean;
  /**
   * Give up on the event, or the wake, that a blocked key is stuck on, and let
   * the key's later events continue. Its saved state is kept.
   */
  skip(reaction: string, key: string): boolean;
  /**
   * Mark every event a step has pending for a key as handled, without running
   * the step. For a caller that did the work itself, in the same transaction.
   * The key's saved state and wake time are kept. Returns how many.
   */
  settle(reaction: string, key: string): number;
  /**
   * Remove a reaction for good, with its state and unhandled deliveries. Not
   * allowed inside a transaction.
   */
  forget(reaction: string): void;
  /** Delete events every reaction has finished with. Returns how many. */
  prune(options: PruneOptions): number;
}

/** A dedupe key was reused for a different event. @public */
export class EventConflictError extends Error {
  readonly code = 'event_conflict';
  constructor(
    readonly topic: string,
    readonly existingEventId: string,
  ) {
    super(
      `Topic "${topic}" already holds a different event under this dedupe key (event ${existingEventId}).`,
    );
    this.name = 'EventConflictError';
  }
}

/** An event or a step's state cannot be stored. @public */
export class EventDataError extends Error {
  readonly code = 'event_data_invalid';
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'EventDataError';
  }
}
