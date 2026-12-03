/**
 * Package-private composition of synchronous runtime persistence operations.
 * RuntimeStore registers its database/cache boundary; the runtime service owns
 * the only operation passed to it. Nothing here is re-exported from the package
 * entrypoint or exposed as a method on the published RuntimeStore class.
 *
 * This is an implementation trust boundary, not a sandbox: SQLite cannot cancel
 * asynchronous JavaScript effects. Only library-owned synchronous operations may
 * enter; Interpret, transports and plugin callbacks stay outside the transaction.
 */

/** An implementation-owned SQLite boundary; its store also restores caches on rollback. */
type RuntimeTransaction = <T>(operation: () => T) => T;

/** Inspect both signatures of a two-overload callback. ReturnType sees only the last. @internal */
export type WriterCallbackResult<Callback extends () => unknown> =
  Callback extends {
    (...args: never[]): infer Earlier;
    (...args: never[]): infer Last;
  }
    ? Earlier | Last
    : ReturnType<Callback>;

/** Check each inferred return branch for a known then member. @internal */
export type ResultWithThen<Result> = Result extends unknown
  ? 'then' extends keyof Result
    ? Result
    : never
  : never;

/** Find a matching overload by assignability. A throwing signature can match any return type. @internal */
export type CallbackWithThenOverload<Callback> = Exclude<
  Extract<Callback, (...args: never[]) => { then: unknown }>,
  (...args: never[]) => never
>;

/** Preserve synchronous object returns when the caller supplies a broader callback type. @internal */
export type ResultWithoutThen<Result> = Result extends object
  ? Result & { then?: never }
  : Result;

/** Infer the whole callback and reject any known return branch with a then member. @internal */
export type SynchronousWriterCallback<Callback extends () => unknown> =
  Callback &
    (() => ResultWithoutThen<WriterCallbackResult<Callback>>) &
    (unknown extends WriterCallbackResult<Callback>
      ? never
      : [
            CallbackWithThenOverload<Callback>,
            ResultWithThen<WriterCallbackResult<Callback>>,
          ] extends [never, never]
        ? unknown
        : never);

/**
 * Weak registration keeps the database private. Each runner and native liveness
 * predicate belong to the same store-owned SQLite connection; a separate flag
 * could miss SQLite ending a transaction underneath a nested savepoint.
 */
const transactions = new WeakMap<
  object,
  {
    /** Owns synchronous admission and restores the last committed recipient cache on failure. */
    readonly transaction: RuntimeTransaction;
    /** Reads SQLite's actual transaction state without beginning or repairing a transaction. */
    readonly isActive: () => boolean;
  }
>();

/**
 * Register the store's synchronous runner and a read-only native predicate for
 * that same connection. Registration composes library-owned persistence only;
 * it does not expose the connection or accept a source/plugin transaction mode.
 * @internal
 */
export function registerRuntimeTransaction(
  store: object,
  transaction: RuntimeTransaction,
  isActive: () => boolean,
): void {
  transactions.set(store, { transaction, isActive });
}

/**
 * Compose one synchronous admission span using the runtime's deterministic work.
 * @internal
 */
export function runRuntimeTransaction<Callback extends () => unknown>(
  store: object,
  operation: SynchronousWriterCallback<Callback>,
  writer?: 'notify-edit',
): WriterCallbackResult<Callback>;
/** @internal */
export function runRuntimeTransaction(
  store: object,
  operation: () => unknown,
  writer?: 'notify-edit',
): unknown {
  const transaction = transactions.get(store);
  if (!transaction)
    throw new Error('Runtime store transaction is not registered.');
  if (writer === 'notify-edit') {
    return transaction.transaction(() => {
      const result = operation();
      if (result && typeof result === 'object' && 'then' in result) {
        throw new Error('Notify edit writer callback must be synchronous.');
      }
      return result;
    });
  }
  return transaction.transaction(operation);
}

/**
 * Preserve the original materialization error when SQLite has ended the owning
 * transaction. Retrying a suffix in that state would create an unrelated commit
 * after its successful prefix was rolled back. A live savepoint-local failure
 * remains eligible for ordinary suffix admission.
 * @internal
 */
export function rethrowIfRuntimeTransactionAborted(
  store: object,
  error: unknown,
): void {
  const transaction = transactions.get(store);
  if (!transaction) {
    throw new Error('Runtime store transaction is not registered.');
  }
  if (!transaction.isActive()) {
    throw error;
  }
}
