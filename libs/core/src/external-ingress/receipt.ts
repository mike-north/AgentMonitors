/** Persistence for one external receipt inside the store's owned transaction (002 §2.6.1). */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { TextDecoder, types } from 'node:util';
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
import { safeDiagnosticText } from '../runtime/diagnostic-text.js';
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
type ReceiptRow = typeof externalEventReceipts.$inferSelect;
type RawReceiptRow = Record<keyof ReceiptRow, unknown>;
type RawSequenceRow = Record<
  keyof typeof externalObjectSequences.$inferSelect,
  unknown
>;
type Route = Pick<ReceiptRow, 'workspaceIdentity' | 'monitorId' | 'source'>;
type ReceiptKey = Route & Pick<ReceiptRow, 'upstreamEventId'>;
type ReceiptStatusKey = Pick<Route, 'workspaceIdentity'> & {
  receiptId: string;
};
type SequenceKey = Route & Pick<ReceiptRow, 'objectId'>;
type SequenceReceipt = ReceiptKey &
  SequenceKey & { receiptId: string; objectSequence: number };

const inFlightReceipts = new WeakMap<Database, Map<string, SequenceReceipt>>();
const parseJson = JSON.parse;
// A leading U+FEFF is part of the stored value, including when it is in a key.
const storedTextDecoder = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
});
const utf8ReceiptConnections = new WeakSet<Database>();
const storedUlid = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;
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

/** SQLite casts text to bytes in the database's declared encoding. @internal */
function requireUtf8ReceiptStorage(client: Database): void {
  if (utf8ReceiptConnections.has(client)) return;
  if (client.pragma('encoding', { simple: true }) !== 'UTF-8') {
    throw new Error('External receipt storage requires UTF-8 SQLite encoding.');
  }
  utf8ReceiptConnections.add(client);
}

const receiptTextColumns = {
  id: 'id',
  workspaceIdentity: 'workspace_identity',
  monitorId: 'monitor_id',
  source: 'source',
  upstreamEventId: 'upstream_event_id',
  semanticHash: 'semantic_hash',
  objectId: 'object_id',
  eventKind: 'event_kind',
  changeKind: 'change_kind',
  occurredAt: 'occurred_at',
  outcome: 'outcome',
  eventIds: 'event_ids',
};
const sequenceTextColumns = {
  id: 'id',
  workspaceIdentity: 'workspace_identity',
  monitorId: 'monitor_id',
  source: 'source',
  objectId: 'object_id',
  receiptId: 'receipt_id',
  upstreamEventId: 'upstream_event_id',
};

/** Bypass the driver's replacement decoding while preserving NULL and rejecting other types. */
function selectTextBytes(columns: Record<string, string>): string {
  return Object.entries(columns)
    .map(
      ([key, column]) =>
        `CASE typeof(${column}) WHEN 'text' THEN CAST(${column} AS BLOB) WHEN 'null' THEN NULL ELSE 0 END AS ${key}`,
    )
    .join(', ');
}

function readSqliteText(value: unknown, invalid: () => never): string {
  if (!Buffer.isBuffer(value)) return invalid();
  try {
    return storedTextDecoder.decode(value);
  } catch {
    return invalid();
  }
}

function readTextColumns<Key extends string>(
  row: Record<NoInfer<Key>, unknown>,
  columns: Record<Key, string>,
  invalid: () => never,
): Record<Key, string> {
  const text = {} as Record<Key, string>;
  for (const key of Object.keys(columns) as Key[]) {
    text[key] = readSqliteText(row[key], invalid);
  }
  return text;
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

function readStoredReceipt(row: RawReceiptRow): {
  receipt: ExternalEventReceiptRecord;
  workspaceIdentity: string;
  semanticHash: string;
} {
  const {
    id: receiptId,
    workspaceIdentity,
    semanticHash,
    monitorId,
    source,
    upstreamEventId,
    objectId,
    eventKind,
    changeKind,
    occurredAt,
    outcome,
    eventIds: encodedEventIds,
  } = readTextColumns(row, receiptTextColumns, () =>
    invalidStoredReceipt('text encoding or storage type'),
  );
  const lastError =
    row.lastError === null
      ? null
      : readSqliteText(row.lastError, () =>
          invalidStoredReceipt('retry state'),
        );
  const objectSequence = readSqliteCounter(row.objectSequence);
  if (objectSequence === undefined) invalidStoredReceipt('object sequence');
  if (
    !storedUlid.test(receiptId) ||
    !isIdentity(workspaceIdentity) ||
    !/^[0-9a-f]{64}$/.test(semanticHash)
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
    (lastError !== null && safeDiagnosticText(lastError) !== lastError)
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
    eventIds = readEventIds(parseJson(encodedEventIds));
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
    workspaceIdentity,
    semanticHash,
    receipt: {
      receiptId,
      monitorId,
      source,
      upstreamEventId,
      objectId,
      objectSequence,
      eventKind,
      changeKind: validation.envelope.changeKind,
      occurredAt,
      outcome,
      eventIds,
      attemptCount,
      lastError,
      nextAttemptAt,
      acceptedAt,
      materializedAt,
      updatedAt,
    },
  };
}

const receiptSelection = `SELECT ${selectTextBytes({ ...receiptTextColumns, lastError: 'last_error' })},
  object_sequence AS objectSequence, attempt_count AS attemptCount,
  next_attempt_at AS nextAttemptAt, accepted_at AS acceptedAt,
  materialized_at AS materializedAt, updated_at AS updatedAt FROM external_event_receipts`;

function findStoredReceipt(
  client: Database,
  key: ReceiptKey | ReceiptStatusKey,
) {
  const row =
    'receiptId' in key
      ? client
          .prepare<
            [ReceiptStatusKey],
            RawReceiptRow
          >(`${receiptSelection} WHERE workspace_identity COLLATE BINARY = @workspaceIdentity AND id COLLATE BINARY = @receiptId`)
          .safeIntegers()
          .get(key)
      : client
          .prepare<[ReceiptKey], RawReceiptRow>(
            `${receiptSelection}
        WHERE workspace_identity COLLATE BINARY = @workspaceIdentity AND monitor_id = @monitorId
          AND source = @source AND upstream_event_id = @upstreamEventId`,
          )
          .safeIntegers()
          .get(key);
  if (!row) return undefined;
  requireUtf8ReceiptStorage(client);
  const stored = readStoredReceipt(row);
  if (
    stored.workspaceIdentity !== key.workspaceIdentity ||
    ('receiptId' in key && stored.receipt.receiptId !== key.receiptId)
  ) {
    return undefined;
  }
  return stored;
}

/** Read one exact workspace's compact receipt through the shared raw-row decoder. @internal */
export function readExternalEventReceiptStatus(
  client: Database,
  workspaceIdentity: string,
  receiptId: string,
): ExternalEventReceiptRecord | null {
  if (!isIdentity(workspaceIdentity) || !isIdentity(receiptId)) {
    throw new TypeError(
      'External event receipt lookup requires nonempty, well-formed Unicode identifiers.',
    );
  }
  return (
    findStoredReceipt(client, { workspaceIdentity, receiptId })?.receipt ?? null
  );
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

const sequenceSelection = `SELECT ${selectTextBytes(sequenceTextColumns)},
  highest_sequence AS highestSequence, updated_at AS updatedAt FROM external_object_sequences
  WHERE workspace_identity COLLATE BINARY = @workspaceIdentity AND monitor_id = @monitorId
    AND source = @source AND object_id = @objectId`;

/** Validate a mark against its stored receipt or matching in-flight reservation on this connection. @internal */
export function readExternalObjectSequence(client: Database, key: SequenceKey) {
  if (
    !isIdentity(key.workspaceIdentity) ||
    !isIdentity(key.monitorId) ||
    !isIdentity(key.source) ||
    !isIdentity(key.objectId)
  ) {
    throw new TypeError(
      'External object sequence lookup requires nonempty, well-formed Unicode identifiers.',
    );
  }
  const raw = client
    .prepare<[SequenceKey], RawSequenceRow>(sequenceSelection)
    .safeIntegers()
    .get(key);
  if (!raw) return undefined;
  requireUtf8ReceiptStorage(client);
  const row = readTextColumns(raw, sequenceTextColumns, invalidStoredSequence);
  const highestSequence = readSqliteCounter(raw.highestSequence);
  const updatedAt = readSqliteDate(raw.updatedAt);
  if (
    row.workspaceIdentity !== key.workspaceIdentity ||
    row.monitorId !== key.monitorId ||
    row.source !== key.source ||
    row.objectId !== key.objectId ||
    !storedUlid.test(row.id) ||
    !storedUlid.test(row.receiptId) ||
    !isIdentity(row.upstreamEventId) ||
    highestSequence === undefined ||
    !updatedAt
  ) {
    invalidStoredSequence();
  }
  const stored = findStoredReceipt(client, {
    workspaceIdentity: row.workspaceIdentity,
    receiptId: row.receiptId,
  });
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
  // An enclosing reservation is pending only while its globally unique receipt ID is absent.
  if (
    !stored &&
    client
      .prepare<[string]>('SELECT 1 FROM external_event_receipts WHERE id = ?')
      .get(row.receiptId)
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
  requireUtf8ReceiptStorage(client);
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
    const stored = findStoredReceipt(client, { workspaceIdentity, receiptId });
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
