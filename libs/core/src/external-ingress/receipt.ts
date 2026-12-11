/** Persistence for one external receipt inside the store's owned transaction (002 §2.6.1). */
import { AsyncLocalStorage } from 'node:async_hooks';
import { types } from 'node:util';
import { and, eq, lt } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { Database } from 'better-sqlite3';
import { ulid } from 'ulid';
import {
  externalEventReceipts,
  externalObjectSequences,
} from '../storage/schema.js';
import type {
  ExternalEventReceiptDecision,
  ExternalEventReceiptInput,
  ExternalEventReceiptOperation,
  ExternalEventReceiptRecord,
} from '../runtime/types.js';
import {
  EXTERNAL_EVENT_SCHEMA,
  isWellFormedExternalIdentity,
  validateExternalEventEnvelope,
  type ExternalEventEnvelope,
} from './contract.js';
import { externalEventSemanticHash } from './identity.js';
import { canonicalJsonStringify } from './json.js';

type ReceiptDb = BetterSQLite3Database<
  typeof import('../storage/schema.js')
> & {
  $client: Database;
};
type ReceiptNumberColumn =
  | 'objectSequence'
  | 'attemptCount'
  | 'acceptedAt'
  | 'updatedAt'
  | 'materializedAt'
  | 'nextAttemptAt';
type ReceiptRow = Omit<
  typeof externalEventReceipts.$inferSelect,
  ReceiptNumberColumn
> &
  Record<ReceiptNumberColumn, unknown>;
type SequenceRow = Omit<
  typeof externalObjectSequences.$inferSelect,
  'highestSequence' | 'updatedAt'
> & {
  highestSequence: unknown;
  updatedAt: unknown;
};
type Route = Pick<ReceiptRow, 'workspaceIdentity' | 'monitorId' | 'source'>;
type ReceiptKey = Route & Pick<ReceiptRow, 'upstreamEventId'>;
type SequenceKey = Route & Pick<ReceiptRow, 'objectId'>;
type SequenceReceipt = ReceiptKey &
  SequenceKey & { receiptId: string; objectSequence: number };

const inFlightReceipts = new WeakMap<Database, Map<string, SequenceReceipt>>();
const parseJson = JSON.parse;
const receiptCallback = new AsyncLocalStorage<{
  client: Database;
  active: boolean;
}>();
// Binding an async function keeps its prototype but hides its async brand.
const asyncFunctionPrototype: unknown = Object.getPrototypeOf(async () => {
  await Promise.resolve();
});

/** A native SQLite rollback can end the owning transaction beneath a callback's savepoint. @internal */
export function assertLiveReceiptTransaction(client: Database): void {
  const callback = receiptCallback.getStore();
  if (callback?.client === client && !callback.active) {
    throw new Error(
      'External event receipt work must stay inside its synchronous callback.',
    );
  }
  if (inFlightReceipts.has(client) && !client.inTransaction) {
    throw new Error(
      'The external event receipt transaction has been rolled back.',
    );
  }
}

function isIdentity(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    isWellFormedExternalIdentity(value)
  );
}

function timestamp(value: unknown): number {
  return types.isDate(value) ? Date.prototype.getTime.call(value) : NaN;
}

/** Capture the caller's routing identity once and validate all text before using it as a key. @internal */
export function prepareExternalReceipt(
  input: ExternalEventReceiptInput,
  acceptedAt: Date,
) {
  const candidate: unknown = input;
  const workspaceIdentity =
    candidate !== null &&
    typeof candidate === 'object' &&
    'workspaceIdentity' in candidate
      ? candidate.workspaceIdentity
      : undefined;
  if (!isIdentity(workspaceIdentity)) {
    throw new TypeError(
      'External event workspace identity must be nonempty, well-formed Unicode.',
    );
  }
  const acceptedAtMs = timestamp(acceptedAt);
  if (!Number.isFinite(acceptedAtMs)) {
    throw new TypeError('External event receipt timestamp is invalid.');
  }
  const validation = validateExternalEventEnvelope(input.envelope);
  if (!validation.success) throw new TypeError(validation.error.message);
  return {
    workspaceIdentity,
    envelope: validation.envelope,
    semanticHash: externalEventSemanticHash(validation.envelope),
    acceptedAt: new Date(acceptedAtMs),
  };
}

function readEventIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || types.isProxy(value)) return undefined;
  const ids = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const id: unknown = Object.getOwnPropertyDescriptor(value, index)?.value;
    if (!isIdentity(id) || ids.has(id)) return undefined;
    ids.add(id);
  }
  return [...ids];
}

function completionField(value: object, field: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, field);
  if (descriptor && !Object.hasOwn(descriptor, 'value')) {
    throw new TypeError(
      'External event completion fields must be own data properties.',
    );
  }
  return descriptor?.value;
}

function completeExternalReceipt(
  client: Database,
  operation: ExternalEventReceiptOperation,
  receiptId: string,
  acceptedAt: Date,
): Pick<ExternalEventReceiptRecord, 'outcome' | 'eventIds' | 'materializedAt'> {
  if (
    typeof operation !== 'function' ||
    types.isAsyncFunction(operation) ||
    Object.getPrototypeOf(operation) === asyncFunctionPrototype
  ) {
    throw new TypeError(
      'External event receipt operation must be synchronous.',
    );
  }
  const context = { client, active: true };
  let completion: unknown;
  try {
    completion = receiptCallback.run(context, () =>
      operation({
        receiptId,
        acceptedAt: new Date(acceptedAt),
      }),
    );
  } finally {
    context.active = false;
  }
  if (types.isPromise(completion)) {
    // Observe a returned rejection without waiting for it inside the transaction.
    void Promise.prototype.then.call(completion, undefined, () => undefined);
    throw new TypeError(
      'External event receipt operation must be synchronous.',
    );
  }
  if (
    completion === null ||
    (typeof completion !== 'object' && typeof completion !== 'function') ||
    types.isProxy(completion)
  ) {
    throw new TypeError('External event completion outcome is invalid.');
  }
  if ('then' in completion) {
    throw new TypeError(
      'External event receipt operation must be synchronous.',
    );
  }
  const outcome = completionField(completion, 'outcome');
  if (outcome === 'materialized') {
    const eventIds = readEventIds(completionField(completion, 'eventIds'));
    if (!eventIds?.length) {
      throw new TypeError(
        'A materialized external event must name unique, nonempty event IDs in well-formed Unicode.',
      );
    }
    const materializedAt = Object.hasOwn(completion, 'materializedAt')
      ? timestamp(completionField(completion, 'materializedAt'))
      : acceptedAt.getTime();
    if (!Number.isFinite(materializedAt)) {
      throw new TypeError(
        'External event materialization timestamp is invalid.',
      );
    }
    return { outcome, eventIds, materializedAt: new Date(materializedAt) };
  }
  if (outcome !== 'held' && outcome !== 'suppressed') {
    throw new TypeError('External event completion outcome is invalid.');
  }
  if ('eventIds' in completion || 'materializedAt' in completion) {
    throw new TypeError(
      'Only a materialized external event may carry event IDs or a materialization timestamp.',
    );
  }
  return { outcome, eventIds: [], materializedAt: null };
}

function invalidStoredReceipt(rule: string): never {
  throw new Error(`Stored external event receipt is invalid: ${rule}.`);
}

// Native statements use safeIntegers so SQLite INTEGER is distinguishable from REAL.
function readSqliteCounter(value: unknown): number | undefined {
  return typeof value === 'bigint' &&
    value >= 0n &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : undefined;
}

/** Epoch seconds corresponding to JavaScript Date's inclusive millisecond range. */
const maxDateSeconds = 8_640_000_000_000n;

function readSqliteDate(value: unknown): Date | undefined {
  return typeof value === 'bigint' &&
    value >= -maxDateSeconds &&
    value <= maxDateSeconds
    ? new Date(Number(value) * 1_000)
    : undefined;
}

function readStoredReceipt(row: ReceiptRow): ExternalEventReceiptRecord {
  const {
    id: receiptId,
    monitorId,
    source,
    upstreamEventId,
    objectId,
    eventKind,
    changeKind,
    occurredAt,
    outcome,
    lastError,
  } = row;
  const objectSequence = readSqliteCounter(row.objectSequence);
  if (objectSequence === undefined) invalidStoredReceipt('object sequence');
  if (
    !isIdentity(receiptId) ||
    !isIdentity(row.workspaceIdentity) ||
    typeof row.semanticHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(row.semanticHash)
  ) {
    invalidStoredReceipt('identity or semantic hash');
  }
  const validation = validateExternalEventEnvelope({
    schema: EXTERNAL_EVENT_SCHEMA,
    monitorId,
    source,
    upstreamEventId,
    objectId,
    objectSequence,
    eventKind,
    changeKind,
    occurredAt,
    resumeToken: 'receipt',
    scope: {},
    state: {},
  });
  if (!validation.success) {
    throw new Error(
      `Stored external event receipt is invalid: ${validation.error.message}`,
    );
  }
  const attemptCount = readSqliteCounter(row.attemptCount);
  if (
    attemptCount === undefined ||
    (lastError !== null && typeof lastError !== 'string')
  ) {
    invalidStoredReceipt('retry state');
  }
  const acceptedAt = readSqliteDate(row.acceptedAt);
  const updatedAt = readSqliteDate(row.updatedAt);
  const nextAttemptAt =
    row.nextAttemptAt === null ? null : readSqliteDate(row.nextAttemptAt);
  const materializedAt =
    row.materializedAt === null ? null : readSqliteDate(row.materializedAt);
  if (
    !acceptedAt ||
    !updatedAt ||
    nextAttemptAt === undefined ||
    materializedAt === undefined
  ) {
    invalidStoredReceipt('timestamp');
  }

  let eventIds: string[] | undefined;
  try {
    if (typeof row.eventIds === 'string')
      eventIds = readEventIds(parseJson(row.eventIds));
  } catch {
    invalidStoredReceipt('event IDs');
  }
  if (!eventIds) invalidStoredReceipt('event IDs');
  if (outcome === 'materialized') {
    if (
      eventIds.length === 0 ||
      materializedAt === null ||
      nextAttemptAt !== null
    ) {
      invalidStoredReceipt('materialized outcome');
    }
  } else {
    if (eventIds.length !== 0 || materializedAt !== null)
      invalidStoredReceipt('event correlation');
    switch (outcome) {
      case 'held':
        break;
      case 'suppressed':
        if (nextAttemptAt !== null)
          invalidStoredReceipt('suppressed retry state');
        break;
      case 'stale':
        if (attemptCount !== 0 || lastError !== null || nextAttemptAt !== null)
          invalidStoredReceipt('stale retry state');
        break;
      case 'failed':
        if (attemptCount === 0 || lastError === null || nextAttemptAt !== null)
          invalidStoredReceipt('failed retry state');
        break;
      default:
        invalidStoredReceipt('unknown outcome');
    }
  }
  return {
    receiptId,
    monitorId,
    source,
    upstreamEventId,
    objectId,
    objectSequence,
    eventKind,
    changeKind,
    occurredAt,
    outcome,
    eventIds,
    attemptCount,
    lastError,
    nextAttemptAt,
    acceptedAt,
    materializedAt,
    updatedAt,
  };
}

const receiptSelection = `SELECT id, workspace_identity AS workspaceIdentity, monitor_id AS monitorId,
  source, upstream_event_id AS upstreamEventId, semantic_hash AS semanticHash, object_id AS objectId,
  object_sequence AS objectSequence, event_kind AS eventKind, change_kind AS changeKind,
  occurred_at AS occurredAt, outcome, event_ids AS eventIds, attempt_count AS attemptCount,
  last_error AS lastError, next_attempt_at AS nextAttemptAt, accepted_at AS acceptedAt,
  materialized_at AS materializedAt, updated_at AS updatedAt FROM external_event_receipts`;

function findStoredReceipt(client: Database, key: ReceiptKey | string) {
  const row =
    typeof key === 'string'
      ? client
          .prepare<[string], ReceiptRow>(`${receiptSelection} WHERE id = ?`)
          .safeIntegers()
          .get(key)
      : client
          .prepare<[ReceiptKey], ReceiptRow>(
            `${receiptSelection}
        WHERE workspace_identity = @workspaceIdentity AND monitor_id = @monitorId
          AND source = @source AND upstream_event_id = @upstreamEventId`,
          )
          .safeIntegers()
          .get(key);
  if (!row) return undefined;
  return {
    receipt: readStoredReceipt(row),
    workspaceIdentity: row.workspaceIdentity,
    semanticHash: row.semanticHash,
  };
}

const storedEnvelopeFields = [
  'monitorId',
  'source',
  'upstreamEventId',
  'objectId',
  'objectSequence',
  'eventKind',
  'changeKind',
  'occurredAt',
] as const;

function assertMatchingStoredEnvelope(
  receipt: ExternalEventReceiptRecord,
  envelope: ExternalEventEnvelope,
): void {
  if (
    storedEnvelopeFields.some((field) => receipt[field] !== envelope[field])
  ) {
    invalidStoredReceipt(
      'envelope fields disagree with the matching semantic hash',
    );
  }
}

function receiptIdentity(key: ReceiptKey): string {
  return canonicalJsonStringify([
    key.workspaceIdentity,
    key.monitorId,
    key.source,
    key.upstreamEventId,
  ]);
}

function invalidStoredSequence(): never {
  throw new Error('Stored external object sequence is invalid.');
}

/** Validate a mark against its stored receipt or matching in-flight reservation on this connection. @internal */
export function readExternalObjectSequence(client: Database, key: SequenceKey) {
  const row = client
    .prepare<[SequenceKey], SequenceRow>(
      `SELECT id, workspace_identity AS workspaceIdentity,
    monitor_id AS monitorId, source, object_id AS objectId, highest_sequence AS highestSequence,
    receipt_id AS receiptId, upstream_event_id AS upstreamEventId, updated_at AS updatedAt
    FROM external_object_sequences WHERE workspace_identity = @workspaceIdentity AND monitor_id = @monitorId
      AND source = @source AND object_id = @objectId`,
    )
    .safeIntegers()
    .get(key);
  if (!row) return undefined;
  const highestSequence = readSqliteCounter(row.highestSequence);
  const updatedAt = readSqliteDate(row.updatedAt);
  if (
    !isIdentity(row.id) ||
    !isIdentity(row.receiptId) ||
    !isIdentity(row.upstreamEventId) ||
    highestSequence === undefined ||
    !updatedAt
  ) {
    invalidStoredSequence();
  }
  const stored = findStoredReceipt(client, row.receiptId);
  const receipt: SequenceReceipt | undefined = stored
    ? { ...stored.receipt, workspaceIdentity: stored.workspaceIdentity }
    : client.inTransaction
      ? inFlightReceipts.get(client)?.get(receiptIdentity(row))
      : undefined;
  if (
    !receipt ||
    stored?.receipt.outcome === 'stale' ||
    receipt.receiptId !== row.receiptId ||
    receipt.workspaceIdentity !== row.workspaceIdentity ||
    receipt.monitorId !== row.monitorId ||
    receipt.source !== row.source ||
    receipt.objectId !== row.objectId ||
    receipt.upstreamEventId !== row.upstreamEventId ||
    receipt.objectSequence !== highestSequence
  ) {
    invalidStoredSequence();
  }
  return { ...row, highestSequence, updatedAt };
}

/** Read and raise the mark under the writer lock before invoking re-entrant work. */
function reserveSequence(
  db: ReceiptDb,
  {
    workspaceIdentity,
    envelope,
    acceptedAt,
  }: ReturnType<typeof prepareExternalReceipt>,
  receiptId: string,
): boolean {
  const { monitorId, source, objectId, objectSequence, upstreamEventId } =
    envelope;
  const current = readExternalObjectSequence(db.$client, {
    workspaceIdentity,
    monitorId,
    source,
    objectId,
  });
  const mark = {
    highestSequence: objectSequence,
    receiptId,
    upstreamEventId,
    updatedAt: acceptedAt,
  };
  if (current) {
    if (objectSequence <= current.highestSequence) return false;
    const updated = db
      .update(externalObjectSequences)
      .set(mark)
      .where(
        and(
          eq(externalObjectSequences.id, current.id),
          lt(externalObjectSequences.highestSequence, objectSequence),
        ),
      )
      .run();
    if (updated.changes !== 1)
      throw new Error('External object sequence was not advanced.');
  } else {
    const inserted = db
      .insert(externalObjectSequences)
      .values({
        id: ulid(),
        workspaceIdentity,
        monitorId,
        source,
        objectId,
        ...mark,
      })
      .run();
    if (inserted.changes !== 1)
      throw new Error('External object sequence was not reserved.');
  }
  return true;
}

/** Decide and persist a prepared receipt within the caller's immediate transaction or savepoint. @internal */
export function writeExternalReceipt(
  db: ReceiptDb,
  input: ReturnType<typeof prepareExternalReceipt>,
  operation: ExternalEventReceiptOperation,
): ExternalEventReceiptDecision {
  const { workspaceIdentity, envelope, semanticHash, acceptedAt } = input;
  const {
    monitorId,
    source,
    upstreamEventId,
    objectId,
    objectSequence,
    eventKind,
    changeKind,
    occurredAt,
  } = envelope;
  const key = { workspaceIdentity, monitorId, source, upstreamEventId };
  const identity = receiptIdentity(key);
  const client = db.$client;
  const inFlight =
    inFlightReceipts.get(client) ?? new Map<string, SequenceReceipt>();
  if (inFlight.has(identity)) {
    throw new Error(
      'This external event is already being accepted by an enclosing receipt operation.',
    );
  }
  const existing = findStoredReceipt(client, key);
  if (existing) {
    if (existing.semanticHash !== semanticHash) {
      return {
        decision: 'conflict',
        existingReceiptId: existing.receipt.receiptId,
      };
    }
    assertMatchingStoredEnvelope(existing.receipt, envelope);
    return { decision: 'duplicate', receipt: existing.receipt };
  }

  const receiptId = ulid();
  const reserved = reserveSequence(db, input, receiptId);
  if (reserved) {
    inFlight.set(identity, { ...key, receiptId, objectId, objectSequence });
    inFlightReceipts.set(client, inFlight);
  }
  try {
    const completion = reserved
      ? completeExternalReceipt(client, operation, receiptId, acceptedAt)
      : { outcome: 'stale' as const, eventIds: [], materializedAt: null };
    assertLiveReceiptTransaction(client);
    db.insert(externalEventReceipts)
      .values({
        id: receiptId,
        workspaceIdentity,
        monitorId,
        source,
        upstreamEventId,
        semanticHash,
        objectId,
        objectSequence,
        eventKind,
        changeKind,
        occurredAt,
        outcome: completion.outcome,
        eventIds: canonicalJsonStringify(completion.eventIds),
        materializedAt: completion.materializedAt,
        acceptedAt,
        updatedAt: acceptedAt,
      })
      .run();
    const stored = findStoredReceipt(client, receiptId);
    if (!stored) throw new Error('External event receipt was not persisted.');
    if (
      stored.semanticHash !== semanticHash ||
      stored.workspaceIdentity !== workspaceIdentity
    ) {
      invalidStoredReceipt(
        'identity or semantic hash changed during acceptance',
      );
    }
    assertMatchingStoredEnvelope(stored.receipt, envelope);
    return { decision: 'accepted', receipt: stored.receipt };
  } finally {
    if (reserved) {
      inFlight.delete(identity);
      if (inFlight.size === 0) inFlightReceipts.delete(client);
    }
  }
}
