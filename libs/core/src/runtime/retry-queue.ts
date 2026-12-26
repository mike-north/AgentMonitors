/**
 * Retained observations: emitted, but not yet saved as events (002 §2.7). The
 * events package keeps them in admission order and counts their attempts; this
 * module gives them their monitor route, capacity and record shape.
 */
import {
  openEvents,
  type EventDatabase,
  type Events,
  type KeyResult,
  type PendingEvent,
  type Reaction,
} from '@agentmonitors/events';
import { safeDiagnosticText } from './diagnostic-text.js';
import {
  deserializeRetryEnvelope,
  type SerializedRetryEnvelope,
} from './retry-envelope.js';
import {
  MATERIALIZATION_RETRY_DELAYS_MS,
  MATERIALIZATION_RETRY_MAX_ATTEMPTS,
  type MaterializationRetryDiagnostic,
  type MaterializationRetryRecord,
} from './types.js';

/** Durable names in the events package's tables. */
const TOPIC = 'monitor-event';
const REACTION = 'materialize';
/** Every event no reaction still needs. */
const ANY_TIME = new Date(8_640_000_000_000_000);

const [FIRST_DELAY_MS, ...LATER_DELAYS_MS] = MATERIALIZATION_RETRY_DELAYS_MS;

/** What an observation queued behind a failed one reports as its error. @internal */
export const DEFERRED_RETRY_MESSAGE =
  'Deferred behind an earlier observation that failed materialization.';

/** One monitor in one workspace. Its observations complete strictly in order. */
export interface RetryRoute {
  monitorId: string;
  workspacePath: string | null;
}

interface RetainedObservation {
  /** Its reserved position among all events, or null from before those existed. */
  admissionSequence: number | null;
  envelope: SerializedRetryEnvelope;
}

/** A retained observation as the step that completes it receives it. */
export interface RetainedWork {
  record: MaterializationRetryRecord;
  admissionSequence: number | null;
}

/** What is known of a retained observation without reading it. */
interface Listed extends MaterializationRetryDiagnostic {
  route: RetryRoute;
  bytes: number;
  /** It waits for an older observation of its monitor. */
  behind: boolean;
}

/** A route as an event key. @internal */
export function routeKey({ workspacePath, monitorId }: RetryRoute): string {
  return JSON.stringify([workspacePath, monitorId]);
}

function parseRoute(key: string): RetryRoute {
  const [workspacePath, monitorId] = JSON.parse(key) as [string | null, string];
  return { workspacePath, monitorId };
}

export class RetryQueue {
  private readonly events: Events;
  private now: Date | undefined;
  private work: (() => void) | undefined;

  constructor(db: EventDatabase) {
    this.events = openEvents(db, { clock: () => this.now ?? new Date() });
    this.events.react({
      name: REACTION,
      on: TOPIC,
      step: ({ cause }) => {
        if (cause.kind !== 'event' || !this.work) {
          throw new Error('A retained observation was run without its work.');
        }
        this.work();
        return undefined;
      },
      retry: {
        maxAttempts: MATERIALIZATION_RETRY_MAX_ATTEMPTS,
        delaysMs: LATER_DELAYS_MS,
      },
    } satisfies Reaction);
  }

  /**
   * Queue one observation behind any already retained for its monitor. The
   * first one waits the initial delay, because its caller just failed to save it.
   */
  add(
    route: RetryRoute,
    observation: RetainedObservation,
    error: string,
    now: Date,
  ): string {
    return this.at(now, () => {
      const key = routeKey(route);
      const first = this.oldest(route) === undefined;
      const { event } = this.events.append({
        topic: TOPIC,
        key,
        data: observation,
      });
      if (first) this.delay(key, error, now);
      return event.id;
    });
  }

  /** Oldest first, without loading any stored observation. */
  list(route?: RetryRoute): Listed[] {
    const waiting = new Set<string>();
    return this.events
      .pending(REACTION, route ? { key: routeKey(route) } : {})
      .map((pending) => {
        const behind = waiting.has(pending.key);
        waiting.add(pending.key);
        return toListed(pending, behind);
      });
  }

  oldest(route: RetryRoute): string | undefined {
    return this.events.pending(REACTION, { key: routeKey(route), limit: 1 })[0]
      ?.id;
  }

  find(id: string): RetainedWork | undefined {
    const event = this.events.get(id);
    if (event?.topic !== TOPIC) return undefined;
    const route = parseRoute(event.key);
    const [pending] = this.events.pending(REACTION, { key: event.key, id });
    if (!pending) return undefined;
    const listed = toListed(pending, this.oldest(route) !== id);
    const { admissionSequence, envelope } = event.data as RetainedObservation;
    const { route: _route, behind: _behind, bytes, ...diagnostic } = listed;
    return {
      admissionSequence,
      record: {
        ...diagnostic,
        ...route,
        sourceName: envelope.monitor.frontmatter.watch.type,
        envelope: deserializeRetryEnvelope(envelope, id),
        envelopeBytes: bytes,
      },
    };
  }

  /**
   * Do `work` for a monitor's oldest observation and remove it. If that fails,
   * the failed attempt is counted and returned. The caller opens the
   * transaction, checks which observation is the oldest, and decides when it
   * is due.
   */
  complete(route: RetryRoute, work: () => void, now?: Date): KeyResult {
    this.now = now;
    this.work = work;
    let result: KeyResult | undefined;
    try {
      result = this.events.runKey(REACTION, routeKey(route));
    } finally {
      this.now = undefined;
      this.work = undefined;
    }
    if (!result) throw new Error('The retained observation cannot run now.');
    if (result.handled) this.prune();
    return result;
  }

  /** Give a stopped observation a fresh set of attempts, after the first delay. */
  rearm(route: RetryRoute, lastError: string, now: Date): void {
    this.at(now, () => {
      const key = routeKey(route);
      this.events.retry(REACTION, key);
      this.delay(key, lastError, now);
    });
  }

  /** Remove a monitor's oldest observation after it has failed. */
  drop(route: RetryRoute): boolean {
    const dropped = this.events.skip(REACTION, routeKey(route));
    this.prune();
    return dropped;
  }

  private prune(): void {
    this.events.prune({ topic: TOPIC, settledBefore: ANY_TIME });
  }

  private delay(key: string, reason: string, now: Date): void {
    const until = new Date(now.getTime() + FIRST_DELAY_MS);
    this.events.defer(REACTION, key, {
      until,
      reason: safeDiagnosticText(reason),
    });
  }

  private at<T>(now: Date, action: () => T): T {
    this.now = now;
    try {
      return action();
    } finally {
      this.now = undefined;
    }
  }
}

function toListed(
  { id, status, attempts, nextAttemptAt, ...pending }: PendingEvent,
  behind: boolean,
): Listed {
  const error =
    pending.lastError ?? (behind ? DEFERRED_RETRY_MESSAGE : undefined);
  return {
    id,
    status: status === 'failed' ? 'terminal' : 'pending',
    attemptCount: attempts,
    nextAttemptAt: nextAttemptAt ?? null,
    lastError: error === undefined ? null : safeDiagnosticText(error),
    createdAt: pending.recordedAt,
    updatedAt: pending.attemptedAt ?? pending.recordedAt,
    route: parseRoute(pending.key),
    bytes: pending.bytes,
    behind,
  };
}

/** Text that is not JSON is kept as it is, to stop its own monitor only. */
function readEnvelope(stored: string): SerializedRetryEnvelope {
  try {
    return JSON.parse(stored) as SerializedRetryEnvelope;
  } catch {
    return stored as unknown as SerializedRetryEnvelope;
  }
}

/** A row of the table that held retained observations before. @internal */
export interface OutboxRow {
  workspace_path: string | null;
  monitor_id: string;
  envelope: string;
  last_error: string | null;
  created_at: number;
  admission_sequence: number | null;
}

/**
 * Move every waiting retry onto the events package, in the order it would have
 * completed, inside the caller's transaction. Each monitor's oldest gets a
 * fresh set of attempts, including one that had stopped.
 * @internal
 */
export function moveRetryOutbox(
  queue: RetryQueue,
  rows: Iterable<OutboxRow>,
): void {
  for (const row of rows) {
    queue.add(
      { monitorId: row.monitor_id, workspacePath: row.workspace_path },
      {
        admissionSequence: row.admission_sequence,
        envelope: readEnvelope(row.envelope),
      },
      row.last_error ?? DEFERRED_RETRY_MESSAGE,
      new Date(row.created_at * 1_000),
    );
  }
}
