import timers from 'node:timers';
import type { ObservationResult } from '../observation/types.js';
import type { MonitorDefinition } from '../schema/types.js';

/** @internal */
export interface AdmissionScope {
  readonly workspacePath: string;
  readonly monitorId: string;
}

/** @internal */
export type AdmissionIdentity = symbol;

/**
 * What a monitor had admitted at one moment, such as the start of a poll. Each
 * part precedes anything observed later, whatever the clock says (002 §1.1.7).
 * @internal
 */
export interface PrecedingWork {
  /** The last committed event's sequence. */
  readonly eventSequence: number;
  /** The latest observation time held for each object. */
  readonly heldMs: ReadonlyMap<string, number>;
}

/** @internal */
export interface DeferredPoll {
  readonly monitor: MonitorDefinition;
  readonly now: Date;
  readonly acquiredAtMs: number;
  /** The serialized baseline captured before calling the source. */
  readonly expectedSourceState: string;
  readonly precedingWork: PrecedingWork | undefined;
  readonly result: ObservationResult;
  readonly ephemeralSessionId?: string;
}

interface Poll {
  readonly identity: AdmissionIdentity;
  retired: boolean;
  /** When the source was called; absent until then. */
  startedAt?: Date;
  deferred?: DeferredPoll;
}

interface AdmissionSlot {
  readonly scope: AdmissionScope;
  readonly leases: Set<AdmissionIdentity>;
  readonly waiters: Set<() => void>;
  policy: MonitorDefinition | null;
  currentPath?: string;
  definitionRevision?: symbol;
  watch?: AdmissionIdentity;
  poll?: Poll;
}

/**
 * Owns process-local admission. All durable reads and writes belong to the runtime.
 * @internal
 */
export class SourceAdmission {
  readonly #slots = new Map<string, AdmissionSlot>();

  private key({ workspacePath, monitorId }: AdmissionScope): string {
    return JSON.stringify([workspacePath, monitorId]);
  }

  private slot(scope: AdmissionScope): AdmissionSlot | undefined {
    return this.#slots.get(this.key(scope));
  }

  private acquireLease(scope: AdmissionScope): {
    slot: AdmissionSlot;
    identity: AdmissionIdentity;
  } {
    const key = this.key(scope);
    let slot = this.#slots.get(key);
    if (!slot) {
      slot = {
        scope: { ...scope },
        leases: new Set(),
        waiters: new Set(),
        policy: null,
      };
      this.#slots.set(key, slot);
    }
    const identity = Symbol(scope.monitorId);
    slot.leases.add(identity);
    return { slot, identity };
  }

  /** Keep the selected definition available across a tick's asynchronous work. */
  acquireEvaluation(scope: AdmissionScope): AdmissionIdentity {
    return this.acquireLease(scope).identity;
  }

  /** Reserve a watcher before startup. Factory creation waits for an outstanding poll. */
  acquireWatch(scope: AdmissionScope): AdmissionIdentity | undefined {
    if (this.slot(scope)?.watch) return undefined;
    const { slot, identity } = this.acquireLease(scope);
    slot.watch = identity;
    return identity;
  }

  availablePollPolicy(scope: AdmissionScope): MonitorDefinition | undefined {
    const slot = this.slot(scope);
    return slot && !slot.watch && !slot.poll
      ? (slot.policy ?? undefined)
      : undefined;
  }

  acquirePoll(scope: AdmissionScope): AdmissionIdentity | undefined {
    const slot = this.slot(scope);
    if (!slot?.policy || slot.watch || slot.poll) return undefined;
    const identity = Symbol(scope.monitorId);
    slot.poll = { identity, retired: false };
    return identity;
  }

  private wake(slot: AdmissionSlot): void {
    for (const wake of slot.waiters) wake();
  }

  private releaseLease(slot: AdmissionSlot, identity: AdmissionIdentity): void {
    slot.leases.delete(identity);
    if (slot.leases.size === 0 && !slot.poll) {
      this.#slots.delete(this.key(slot.scope));
    }
  }

  /** A stale completion has no authority over a successor's slot or waiters. */
  release(scope: AdmissionScope, identity: AdmissionIdentity): void {
    const slot = this.slot(scope);
    if (!slot) return;
    if (slot.poll?.identity === identity) {
      delete slot.poll;
      this.releaseLease(slot, identity);
      this.wake(slot);
    } else if (slot.watch === identity) {
      delete slot.watch;
      this.releaseLease(slot, identity);
      this.wake(slot);
    } else if (slot.leases.has(identity)) {
      this.releaseLease(slot, identity);
    }
  }

  /**
   * In-flight observations keep their slot until they return. Deferred results
   * can be discarded immediately. Retired watchers keep their lease until exit.
   */
  retire(scope: AdmissionScope, identity: AdmissionIdentity): void {
    const slot = this.slot(scope);
    if (!slot) return;
    if (slot.poll?.identity === identity) {
      if (slot.poll.deferred) this.release(scope, identity);
      else slot.poll.retired = true;
    } else if (slot.watch === identity) {
      delete slot.watch;
      this.wake(slot);
    }
  }

  pollsForMonitor({ monitorId }: Pick<AdmissionScope, 'monitorId'>) {
    return [...this.#slots.values()].flatMap(({ scope, poll }) =>
      scope.monitorId === monitorId && poll
        ? [{ scope: { ...scope }, identity: poll.identity }]
        : [],
    );
  }

  /** Undefined means the acquisition has lost permission; null is a closed gate. */
  pollPolicy(
    scope: AdmissionScope,
    identity: AdmissionIdentity,
  ): MonitorDefinition | null | undefined {
    const slot = this.slot(scope);
    if (slot?.poll?.identity !== identity || slot.poll.retired)
      return undefined;
    return slot.policy;
  }

  defer(
    scope: AdmissionScope,
    identity: AdmissionIdentity,
    result: DeferredPoll,
  ): boolean {
    const slot = this.slot(scope);
    const poll = slot?.poll;
    if (
      !slot ||
      poll?.identity !== identity ||
      poll.retired ||
      poll.deferred ||
      slot.policy !== null
    )
      return false;
    poll.deferred = result;
    slot.leases.add(identity);
    return true;
  }

  deferredPollIdentity(scope: AdmissionScope): AdmissionIdentity | undefined {
    const poll = this.slot(scope)?.poll;
    return poll?.deferred ? poll.identity : undefined;
  }

  /** Hand off a retained result, keeping its lease through the synchronous admission call. */
  resumePoll<T>(
    scope: AdmissionScope,
    identity: AdmissionIdentity,
    work: (result: DeferredPoll) => T,
  ): T | undefined {
    const slot = this.slot(scope);
    const poll = slot?.poll;
    if (!slot?.policy || poll?.identity !== identity || !poll.deferred) {
      return undefined;
    }
    delete slot.poll;
    // Use a separate lease for the handoff so even a reentrant release carrying
    // the former poll identity cannot end the handoff's ownership.
    const handoff = Symbol(scope.monitorId);
    slot.leases.delete(identity);
    slot.leases.add(handoff);
    this.wake(slot);
    try {
      return work(poll.deferred);
    } finally {
      this.releaseLease(slot, handoff);
    }
  }

  hasWatch(scope: AdmissionScope): boolean {
    return this.slot(scope)?.watch !== undefined;
  }

  /** Record the time the source was called with. */
  startPoll(
    scope: AdmissionScope,
    identity: AdmissionIdentity,
    startedAt: Date,
  ): void {
    const poll = this.slot(scope)?.poll;
    if (poll?.identity === identity) poll.startedAt = startedAt;
  }

  /** When the live source call that has not returned began, if there is one. */
  openPollStart(scope: AdmissionScope): Date | undefined {
    const poll = this.slot(scope)?.poll;
    return poll && !poll.retired && !poll.deferred ? poll.startedAt : undefined;
  }

  hasOwners(scope: AdmissionScope): boolean {
    return this.slot(scope) !== undefined;
  }

  currentPath(scope: AdmissionScope): string | undefined {
    return this.slot(scope)?.currentPath;
  }

  definitionRevision(scope: AdmissionScope): symbol | undefined {
    return this.slot(scope)?.definitionRevision;
  }

  /** Closing without a new path preserves the latest selected location. */
  block(scope: AdmissionScope, path?: string): void {
    const slot = this.slot(scope);
    if (!slot) return;
    if (path !== undefined) slot.currentPath = path;
    slot.policy = null;
    slot.definitionRevision = Symbol();
    this.wake(slot);
  }

  open(scope: AdmissionScope, definition: MonitorDefinition): void {
    const slot = this.slot(scope);
    if (!slot) return;
    slot.currentPath = definition.filePath;
    slot.policy = definition;
    slot.definitionRevision = Symbol();
    this.wake(slot);
  }

  ownsWatch(scope: AdmissionScope, identity: AdmissionIdentity): boolean {
    return this.slot(scope)?.watch === identity;
  }

  watchPolicy(
    scope: AdmissionScope,
    identity: AdmissionIdentity,
    signal: AbortSignal,
  ) {
    const slot = this.slot(scope);
    if (!signal.aborted && slot?.watch === identity && !slot.poll)
      return slot.policy;
    return undefined;
  }

  /** After a refused pull, also recheck when its elapsed-time delay expires. */
  async waitForWatchDefinition(
    scope: AdmissionScope,
    identity: AdmissionIdentity,
    signal: AbortSignal,
    recheck?: { afterRevision: symbol | undefined; delayMs: number },
  ): Promise<void> {
    const slot = this.slot(scope);
    if (!slot) return;
    const wait: { expired: boolean; wake?: () => void } = { expired: false };
    // Keep one deadline even if a rescan wakes us before a policy is usable.
    const timer =
      recheck &&
      timers.setTimeout(() => {
        wait.expired = true;
        wait.wake?.();
      }, recheck.delayMs);
    try {
      while (
        !wait.expired &&
        !signal.aborted &&
        slot.watch === identity &&
        (!slot.policy ||
          slot.poll ||
          (recheck && slot.definitionRevision === recheck.afterRevision))
      ) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            signal.removeEventListener('abort', wake);
            slot.waiters.delete(wake);
            resolve();
          };
          wait.wake = wake;
          slot.waiters.add(wake);
          signal.addEventListener('abort', wake, { once: true });
        });
      }
    } finally {
      if (timer) timers.clearTimeout(timer);
    }
  }

  /** Recheck cadence after a rescan, cancellation, or the next eligible time (002 §2.3). */
  async waitForWatchCadence(
    scope: AdmissionScope,
    identity: AdmissionIdentity,
    signal: AbortSignal,
    delayMs: number,
  ): Promise<void> {
    const slot = this.slot(scope);
    if (slot?.watch !== identity || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', wake);
        slot.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, delayMs);
      signal.addEventListener('abort', wake, { once: true });
      slot.waiters.add(wake);
    });
  }

  private async waitForWatchPolicy(
    scope: AdmissionScope,
    identity: AdmissionIdentity,
    signal: AbortSignal,
  ): Promise<void> {
    // Preserve the policy wait's separate promise turn so a concurrent rescan
    // can reconcile between definition readiness and the final gate check.
    await this.waitForWatchDefinition(scope, identity, signal);
  }

  /** Reread permission and identity in the synchronous turn that runs the work. */
  async resumeWatch<T>(
    scope: AdmissionScope,
    identity: AdmissionIdentity,
    signal: AbortSignal,
    work: (definition: MonitorDefinition) => T,
  ): Promise<T | undefined> {
    for (;;) {
      await this.waitForWatchPolicy(scope, identity, signal);
      const slot = this.slot(scope);
      if (signal.aborted || slot?.watch !== identity) return undefined;
      if (slot.policy && !slot.poll) return work(slot.policy);
    }
  }

  /** Detached view of live ownership and parked watch work. */
  snapshot() {
    return [...this.#slots.values()].map((slot) => ({
      scope: { ...slot.scope },
      users: slot.leases.size,
      currentPath: slot.currentPath,
      policy: structuredClone(slot.policy),
      poll: slot.poll?.identity,
      watch: slot.watch,
      waiting: slot.waiters.size > 0,
    }));
  }
}

const owners = new WeakMap<object, SourceAdmission>();

/**
 * Return the single admission owner for a runtime.
 * @internal
 */
export function sourceAdmissionFor(runtime: object): SourceAdmission {
  let owner = owners.get(runtime);
  if (!owner) {
    owner = new SourceAdmission();
    owners.set(runtime, owner);
  }
  return owner;
}
