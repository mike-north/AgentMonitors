import type { EventRecord, StepInput, StepResult } from './types.js';

/**
 * When an item goes out.
 *
 * - `immediate`: now, after anything already held.
 * - `debounce`: once `ms` pass without another item. The whole batch goes out.
 * - `throttle`: now, unless one went out less than `ms` ago. Then it is dropped.
 * - `rollup`: with everything else held, at `until`.
 * @public
 */
export type Pacing =
  | { kind: 'immediate' }
  | { kind: 'debounce'; ms: number }
  | { kind: 'throttle'; ms: number }
  | { kind: 'rollup'; until: Date };

/** What pacing one key carries forward. It is plain JSON if the items are. @public */
export interface PaceState<T> {
  /** Items waiting, oldest first, and the time they go out in milliseconds. */
  held?: { items: T[]; dueAt: number };
  /** Throttled items are dropped before this time, in milliseconds. */
  quietUntil?: number;
}

/** @public */
export interface PaceArrival<T> {
  item: T;
  pacing: Pacing;
  /** If a batch is held, send all of it and this item now. */
  flush?: boolean;
}

/** @public */
export interface PaceOptions<T> {
  now: Date;
  /** When the arrivals were received, if that is not `now`. Debounce counts from it. */
  receivedAt?: Date;
  /** Send everything now, including arrivals that would be held. */
  release?: boolean;
  /** Whether an item can be kept for later. One that cannot is `refused`. */
  canHold?: (item: T) => boolean;
}

/** @public */
export interface PaceResult<T> {
  state: PaceState<T>;
  /** Items that go out now, and items that could not be held, in arrival order. */
  settled: { item: T; outcome: 'sent' | 'refused' }[];
  /** Items throttling dropped for good. */
  dropped: T[];
}

/**
 * Decide what goes out now, for one key. Nothing newer ever goes out before an
 * item that is still held.
 * @public
 */
export function advancePace<T>(
  state: PaceState<T>,
  arrivals: PaceArrival<T>[],
  { now, receivedAt = now, release = false, canHold }: PaceOptions<T>,
): PaceResult<T> {
  const nowMs = now.getTime();
  const settled: PaceResult<T>['settled'] = [];
  const dropped: T[] = [];
  let { quietUntil } = state;
  // A refused item keeps its place in the batch until the batch goes out.
  let held = state.held && {
    dueAt: state.held.dueAt,
    entries: state.held.items.map((item) => ({ item, refused: false })),
  };

  const send = (item: T) => {
    settled.push({ item, outcome: 'sent' });
  };
  const sendHeld = () => {
    for (const { item, refused } of held?.entries ?? []) {
      settled.push({ item, outcome: refused ? 'refused' : 'sent' });
    }
    held = undefined;
  };

  if (held && (release || held.dueAt <= nowMs)) sendHeld();

  for (const { item, pacing, flush } of arrivals) {
    if (pacing.kind === 'immediate' || (flush && held)) {
      sendHeld();
      send(item);
    } else if (pacing.kind === 'throttle') {
      if (quietUntil !== undefined && quietUntil > nowMs) {
        dropped.push(item);
        continue;
      }
      sendHeld();
      send(item);
      quietUntil = nowMs + Math.ceil(pacing.ms);
    } else if (canHold && !canHold(item)) {
      if (held) held.entries.push({ item, refused: true });
      else settled.push({ item, outcome: 'refused' });
    } else {
      const dueAt =
        pacing.kind === 'debounce'
          ? receivedAt.getTime() + Math.ceil(pacing.ms)
          : pacing.until.getTime();
      held = {
        dueAt: Math.max(held?.dueAt ?? dueAt, dueAt),
        entries: [...(held?.entries ?? []), { item, refused: false }],
      };
    }
  }
  if (release) sendHeld();

  const items: T[] = [];
  for (const { item, refused } of held?.entries ?? []) {
    if (refused) settled.push({ item, outcome: 'refused' });
    else items.push(item);
  }
  return {
    state: {
      ...(held ? { held: { items, dueAt: held.dueAt } } : {}),
      ...(quietUntil === undefined ? {} : { quietUntil }),
    },
    settled,
    dropped,
  };
}

/** @public */
export interface PaceStepOptions {
  /** The topic to record an event on when it goes out, with the same key and data. */
  to: string;
  /** Choose the pacing of each event. */
  pacing: (event: EventRecord) => Pacing | Omit<PaceArrival<unknown>, 'item'>;
}

/** `at` is when the step last ran, to notice that the clock moved back. */
type StoredPace = PaceState<unknown> & { at?: number };

/**
 * A step that paces events: it holds, drops or passes on each one, by key.
 * Batches and quiet times survive a restart.
 * @public
 */
export function pace({
  to,
  pacing,
}: PaceStepOptions): (input: StepInput) => StepResult {
  return ({ key, cause, state, now }) => {
    const arrivals: PaceArrival<unknown>[] = [];
    if (cause.kind === 'event') {
      const chosen = pacing(cause.event);
      arrivals.push({
        item: cause.event.data,
        ...('kind' in chosen ? { pacing: chosen } : chosen),
      });
    }
    const { at, ...saved } = (state ?? {}) as StoredPace;
    const movedBack = Math.max(0, (at ?? 0) - now.getTime());
    // Keep the quiet time as long as it was, or it would drop events until the
    // clock catches up.
    if (saved.quietUntil !== undefined) saved.quietUntil -= movedBack;
    let result = advancePace(saved, arrivals, { now });
    const { settled } = result;
    const dueAt = result.state.held?.dueAt;
    if (dueAt !== undefined && dueAt <= now.getTime()) {
      result = advancePace(result.state, [], { now });
      settled.push(...result.settled);
    }
    const { held, quietUntil } = result.state;
    const quiet = quietUntil !== undefined && quietUntil > now.getTime();
    const wakeAt = held?.dueAt ?? (quiet ? quietUntil : undefined);
    return {
      emit: settled.map(({ item }) => ({ topic: to, key, data: item })),
      // Once nothing is held and the quiet time is over, the key is idle.
      ...(wakeAt === undefined
        ? {}
        : {
            state: { ...result.state, at: now.getTime() } satisfies StoredPace,
            wakeAt: new Date(wakeAt),
          }),
    };
  };
}
