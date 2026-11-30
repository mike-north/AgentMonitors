import { runRuntimeTransaction } from './runtime-transaction.js';
import { withStoreWriter } from './store-writer.js';

declare const store: object;
declare const promiseLike: () => PromiseLike<number>;
declare const maybePromise: () => number | Promise<number>;
declare const maybePromiseLike: () => number | PromiseLike<number>;
declare const synchronousVoid: () => void;
declare const throws: () => never;
declare function identity<Value>(value: Value): Value;

const asyncWork = async () => await Promise.resolve(1);
const structuralThenable = () => ({
  then(resolve: (value: number) => void) {
    resolve(1);
  },
});

type StructuralThenable = ReturnType<typeof structuralThenable>;
declare const maybeStructuralThenable: () => number | StructuralThenable;
declare const callableThenable: () => (() => number) & StructuralThenable;
declare const optionalThenable: () => Partial<StructuralThenable>;

declare function promiseFirst(): Promise<number>;
declare function promiseFirst(): number;
declare function promiseLast(): number;
declare function promiseLast(): Promise<number>;
declare function mixedArityPromise(): Promise<number>;
declare function mixedArityPromise(mode: 'sync'): number;
declare function earlierThenable(): StructuralThenable;
declare function earlierThenable(): number;
declare function earlierThenable(): string;

const _writerResult = withStoreWriter(store, () => 1) satisfies number;
const _transactionResult = runRuntimeTransaction(
  store,
  () => 1,
) satisfies number;
withStoreWriter(store, synchronousVoid);
runRuntimeTransaction(store, synchronousVoid);
withStoreWriter(store, throws);
runRuntimeTransaction(store, throws);
const _objectResult = withStoreWriter(store, () => ({})) satisfies object;

// @ts-expect-error: The store writer requires a synchronous callback.
void withStoreWriter(store, asyncWork);
// @ts-expect-error: The transaction runner requires a synchronous callback.
void runRuntimeTransaction(store, asyncWork);

// @ts-expect-error: A return-type argument cannot disguise an async callback.
// eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- Probe a void type argument.
void withStoreWriter<void>(store, asyncWork);
// @ts-expect-error: A return-type argument cannot disguise an async callback.
// eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- Probe a void type argument.
void runRuntimeTransaction<void>(store, asyncWork);
// @ts-expect-error: A return-type argument cannot disguise an async callback.
void withStoreWriter<unknown>(store, asyncWork);
// @ts-expect-error: A return-type argument cannot disguise an async callback.
void runRuntimeTransaction<unknown>(store, asyncWork);
// @ts-expect-error: Any cannot replace the callback's own type.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Probe an any type argument.
void withStoreWriter<any>(store, asyncWork);
// @ts-expect-error: Any cannot replace the callback's own type.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Probe an any type argument.
void runRuntimeTransaction<any>(store, asyncWork);
// @ts-expect-error: A return-type argument cannot disguise an async callback.
void withStoreWriter<object>(store, asyncWork);
// @ts-expect-error: A return-type argument cannot disguise an async callback.
void runRuntimeTransaction<object>(store, asyncWork);

// @ts-expect-error: An explicit callback signature cannot erase the result to unknown.
withStoreWriter<() => unknown>(store, asyncWork);
// @ts-expect-error: An explicit callback signature cannot erase the result to unknown.
runRuntimeTransaction<() => unknown>(store, asyncWork);
// @ts-expect-error: An explicit callback signature cannot erase the result to any.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Probe an erased callback result.
void withStoreWriter<() => any>(store, asyncWork);
// @ts-expect-error: An explicit callback signature cannot erase the result to any.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Probe an erased callback result.
void runRuntimeTransaction<() => any>(store, asyncWork);
// @ts-expect-error: An explicit object result still excludes promises.
withStoreWriter<() => object>(store, asyncWork);
// @ts-expect-error: An explicit object result still excludes promises.
runRuntimeTransaction<() => object>(store, asyncWork);

// @ts-expect-error: A non-async callback can also return a promise.
void withStoreWriter(store, () => Promise.resolve(1));
// @ts-expect-error: A non-async callback can also return a promise.
void runRuntimeTransaction(store, () => Promise.resolve(1));
// @ts-expect-error: A generic identity function preserves the async return type.
void withStoreWriter(store, identity(asyncWork));
// @ts-expect-error: A generic identity function preserves the async return type.
void runRuntimeTransaction(store, identity(asyncWork));

// @ts-expect-error: The first overload returns a promise.
void withStoreWriter(store, promiseFirst);
// @ts-expect-error: The first overload returns a promise.
void runRuntimeTransaction(store, promiseFirst);
// @ts-expect-error: The final overload returns a promise.
void withStoreWriter(store, promiseLast);
// @ts-expect-error: The final overload returns a promise.
void runRuntimeTransaction(store, promiseLast);
// @ts-expect-error: The nullary overload returns a promise even when the last overload takes an argument.
void withStoreWriter(store, mixedArityPromise);
// @ts-expect-error: The nullary overload returns a promise even when the last overload takes an argument.
void runRuntimeTransaction(store, mixedArityPromise);
// @ts-expect-error: An earlier overload can return a structural thenable.
withStoreWriter(store, earlierThenable);
// @ts-expect-error: An earlier overload can return a structural thenable.
runRuntimeTransaction(store, earlierThenable);

// @ts-expect-error: PromiseLike returns are asynchronous.
void withStoreWriter(store, promiseLike);
// @ts-expect-error: PromiseLike returns are asynchronous.
void runRuntimeTransaction(store, promiseLike);
// @ts-expect-error: A promise return branch is enough to reject the callback.
void withStoreWriter(store, maybePromise);
// @ts-expect-error: A promise return branch is enough to reject the callback.
void runRuntimeTransaction(store, maybePromise);
// @ts-expect-error: A thenable return branch is enough to reject the callback.
void withStoreWriter(store, maybePromiseLike);
// @ts-expect-error: A thenable return branch is enough to reject the callback.
void runRuntimeTransaction(store, maybePromiseLike);

// @ts-expect-error: A then member is enough without the PromiseLike signature.
withStoreWriter(store, structuralThenable);
// @ts-expect-error: A then member is enough without the PromiseLike signature.
runRuntimeTransaction(store, structuralThenable);
// @ts-expect-error: Reject a structural thenable in a return union.
withStoreWriter(store, maybeStructuralThenable);
// @ts-expect-error: Reject a structural thenable in a return union.
runRuntimeTransaction(store, maybeStructuralThenable);
// @ts-expect-error: A callable result can also have a then member.
withStoreWriter(store, callableThenable);
// @ts-expect-error: A callable result can also have a then member.
runRuntimeTransaction(store, callableThenable);
// @ts-expect-error: Reject a result with an optional then member.
withStoreWriter(store, optionalThenable);
// @ts-expect-error: Reject a result with an optional then member.
runRuntimeTransaction(store, optionalThenable);
