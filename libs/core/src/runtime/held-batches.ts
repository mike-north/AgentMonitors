/**
 * Observations that wait for a debounce or rollup to end (002 §4.7). The events
 * package keeps each one as an event until its batch goes out. What goes out,
 * and when, is decided by the notify policy, not here.
 */
import {
  openEvents,
  type EventDatabase,
  type Events,
} from '@agentmonitors/events';
import { routeKey, type RetryRoute } from './retry-queue.js';
import type { NotifyRuntimeState, StoredObservationEnvelope } from './types.js';

/** Durable names in the events package's tables. */
const TOPIC = 'held-observation';
const REACTION = 'release';
/** Every event no reaction still needs. */
const ANY_TIME = new Date(8_640_000_000_000_000);

/** The part of a monitor's notify state that holds observations. */
export type HeldBatches = Pick<
  NotifyRuntimeState,
  'pendingDebounce' | 'pendingRollup'
>;

type Strategy = 'debounce' | 'rollup';

/** Each strategy's batch has its own order and deadline. */
const batchKey = (route: RetryRoute, strategy: Strategy): string =>
  JSON.stringify([strategy, routeKey(route)]);

/** SQL that is true while a monitor holds an observation in any workspace. */
export const heldBy = (monitorId: string): string =>
  `EXISTS (SELECT 1 FROM events_log WHERE topic = '${TOPIC}'
     AND json_extract(json_extract(key, '$[1]'), '$[1]') = ${monitorId})`;

export class HeldObservations {
  private readonly events: Events;

  constructor(private readonly db: EventDatabase) {
    this.events = openEvents(db);
    this.events.react({
      name: REACTION,
      on: TOPIC,
      step: () => {
        throw new Error('Only the notify policy releases held observations.');
      },
    });
  }

  /** Both batches, oldest observation first. An absent one holds nothing. */
  read(route: RetryRoute): HeldBatches {
    const debounce = this.batch(batchKey(route, 'debounce'));
    const rollup = this.batch(batchKey(route, 'rollup'));
    return {
      ...(debounce.observations.length > 0
        ? {
            pendingDebounce: {
              observations: debounce.observations,
              dueAt: (debounce.dueAt ?? new Date(0)).toISOString(),
            },
          }
        : {}),
      ...(rollup.observations.length > 0
        ? { pendingRollup: { observations: rollup.observations } }
        : {}),
    };
  }

  /**
   * Make the stored batches equal `next`, in the caller's transaction. A batch
   * that only grew keeps the events it has, so holding one more observation
   * does not write the earlier ones again.
   */
  write(route: RetryRoute, next: HeldBatches): void {
    if (!this.db.inTransaction) {
      throw new Error('Held observations change only inside a transaction.');
    }
    const { pendingDebounce, pendingRollup } = next;
    const debounceKey = batchKey(route, 'debounce');
    this.replace(debounceKey, pendingDebounce?.observations ?? []);
    if (pendingDebounce) {
      this.events.defer(REACTION, debounceKey, {
        until: new Date(pendingDebounce.dueAt),
        reason: 'Held until the debounce settles.',
      });
    }
    this.replace(batchKey(route, 'rollup'), pendingRollup?.observations ?? []);
  }

  private batch(key: string): {
    observations: StoredObservationEnvelope[];
    dueAt: Date | undefined;
  } {
    const pending = this.events.pending(REACTION, { key });
    return {
      observations: pending.map(
        ({ id }) => this.events.get(id)?.data as StoredObservationEnvelope,
      ),
      dueAt: pending[0]?.nextAttemptAt,
    };
  }

  private replace(key: string, next: StoredObservationEnvelope[]): void {
    const current = this.batch(key).observations;
    const kept =
      current.length <= next.length &&
      current.every(
        (envelope, index) =>
          JSON.stringify(envelope) === JSON.stringify(next[index]),
      );
    if (!kept) this.release(key);
    for (const data of next.slice(kept ? current.length : 0)) {
      this.events.append({ topic: TOPIC, key, data });
    }
  }

  private release(key: string): void {
    // The caller saves what went out, in the same transaction.
    this.events.settle(REACTION, key);
    this.events.prune({ topic: TOPIC, settledBefore: ANY_TIME });
  }
}
