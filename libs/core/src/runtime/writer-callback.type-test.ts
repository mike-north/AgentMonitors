import { runRuntimeTransaction } from './runtime-transaction.js';
import { withStoreWriter } from './store-writer.js';

declare const store: object;
declare const maybeAsync: () => number | PromiseLike<number>;

const _writerResult = withStoreWriter(store, () => 1) satisfies number;
const _transactionResult = runRuntimeTransaction(
  store,
  () => 1,
) satisfies number;

// @ts-expect-error: The store writer requires a synchronous callback.
void withStoreWriter(store, async () => await Promise.resolve(1));
// @ts-expect-error: The transaction runner requires a synchronous callback.
void runRuntimeTransaction(store, async () => await Promise.resolve(1));

// @ts-expect-error: A callback that sometimes returns a thenable can escape the writer.
void withStoreWriter(store, maybeAsync);
// @ts-expect-error: A callback that sometimes returns a thenable can escape the transaction.
void runRuntimeTransaction(store, maybeAsync);
