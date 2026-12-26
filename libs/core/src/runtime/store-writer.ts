/**
 * Internal connection ownership and narrow runtime-only persistence operations.
 * Keep transaction capabilities and private notify metadata out of the published
 * RuntimeStore surface.
 */
import type { Database } from 'better-sqlite3';
import type { RuntimeDb } from '../storage/db.js';
import { eventTagsError, readEventTags } from './event-tags.js';
import { POST_MONITOR_ID } from './message-policy.js';
import {
  EPHEMERAL_MONITOR_ID_PREFIX,
  type MonitorDoctorReport,
} from './types.js';
import {
  runRuntimeTransaction,
  type SynchronousWriterCallback,
  type WriterCallbackResult,
} from './runtime-transaction.js';
import { HeldObservations } from './held-batches.js';
import type { PolicyNotifyState } from './notify-policy.js';
import {
  InvalidNotifyStateError,
  readNotifyState,
} from './notify-state-reader.js';

/** Store lifetime owns the binding; transaction support never retains a dead store. */
const connections = new WeakMap<object, Database>();
const heldObservations = new WeakMap<object, HeldObservations>();

/** Bind a store to its existing driver; never open a second descriptor. @internal */
export function registerStoreWriter(store: object, db: RuntimeDb): void {
  // RuntimeDb erases the Drizzle driver from its public API; this is the same
  // concrete connection owned by RuntimeStore, not a separately opened handle.
  const client = (db as unknown as { $client: Database }).$client;
  connections.set(store, client);
  heldObservations.set(store, new HeldObservations(client));
}

/** The observations a registered store's monitors hold. @internal */
export function heldBatches(store: object): HeldObservations {
  const held = heldObservations.get(store);
  if (!held) {
    throw new Error('Runtime store has no registered writer.');
  }
  return held;
}

/** Resolve only a registered store's owned connection. @internal */
export function storeWriter(store: object): Database {
  const client = connections.get(store);
  if (!client) {
    throw new Error('Runtime store has no registered writer.');
  }
  return client;
}

/**
 * Own the outer immediate transaction, including reads that decide what to
 * remove. Nested event units use SQLite savepoints; no async work may escape
 * this callback before COMMIT. Joining someone else's transaction is refused.
 *
 * The transaction is the store's registered runtime transaction, the same
 * owned boundary as span admission and the held rollup window flush: a
 * rollback also restores the store's last-projected recipient cache, so a
 * failed drain cannot expose recipients of events it never committed.
 * @internal
 */
export function withStoreWriter<Callback extends () => unknown>(
  store: object,
  action: SynchronousWriterCallback<Callback>,
): WriterCallbackResult<Callback> {
  const client = storeWriter(store);
  if (client.inTransaction) {
    throw new Error('Notify edit requires an owned writer transaction.');
  }
  return runRuntimeTransaction<Callback>(store, action, 'notify-edit');
}

interface AcquisitionRow {
  target_key: string;
  attempted_at_ms: number;
  reservation: string | null;
  dispatching: number;
}

/** Read a target's acquisition, using legacy route state only until a target is known (002 §2.1). @internal */
export function monitorAcquisition(
  store: object,
  workspacePath: string,
  monitorId: string,
  targetKey: string,
): AcquisitionRow | undefined {
  const db = storeWriter(store);
  const row = db
    .prepare(
      `
    SELECT target_key, attempted_at_ms, reservation, dispatching FROM monitor_acquisition
    WHERE workspace_path = ? AND monitor_id = ? AND target_key = ?
  `,
    )
    .get(workspacePath, monitorId, targetKey) as AcquisitionRow | undefined;
  if (row) return row;
  if (
    db
      .prepare(
        `
    SELECT 1 FROM monitor_acquisition WHERE workspace_path = ? AND monitor_id = ? AND target_key != ''
  `,
      )
      .get(workspacePath, monitorId)
  )
    return undefined;
  // The older observation clock only identifies a second. Use its last
  // millisecond so the first interval after upgrading cannot start early.
  const legacy = db
    .prepare(
      `
    SELECT COALESCE(
      (SELECT attempted_at_ms FROM monitor_acquisition WHERE workspace_path = ? AND monitor_id = ? AND target_key = ''),
      (SELECT last_observation_at * 1000 + 999 FROM monitor_state WHERE workspace_path = ? AND monitor_id = ?)
    ) AS attempted_at_ms
  `,
    )
    .get(workspacePath, monitorId, workspacePath, monitorId) as {
    attempted_at_ms: number | null;
  };
  return legacy.attempted_at_ms === null
    ? undefined
    : {
        target_key: '',
        attempted_at_ms: legacy.attempted_at_ms,
        reservation: null,
        dispatching: 0,
      };
}

/** Write the target's reservation or finalized acquisition under the SQLite writer lock (002 §2.1). @internal */
export function writeMonitorAcquisition(
  store: object,
  workspacePath: string,
  monitorId: string,
  targetKey: string,
  now: Date,
  reservation: string | null,
  dispatching = 0,
): void {
  storeWriter(store)
    .prepare(
      `
    INSERT INTO monitor_acquisition (workspace_path, monitor_id, target_key, attempted_at_ms, reservation, dispatching)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_path, monitor_id, target_key) DO UPDATE
    SET attempted_at_ms = excluded.attempted_at_ms, reservation = excluded.reservation, dispatching = excluded.dispatching
  `,
    )
    .run(
      workspacePath,
      monitorId,
      targetKey,
      now.getTime(),
      reservation,
      dispatching,
    );
}

/** Remove a refused start that had no target-specific clock. @internal */
export function deleteMonitorAcquisition(
  store: object,
  workspacePath: string,
  monitorId: string,
  targetKey: string,
): void {
  storeWriter(store)
    .prepare(
      'DELETE FROM monitor_acquisition WHERE workspace_path = ? AND monitor_id = ? AND target_key = ?',
    )
    .run(workspacePath, monitorId, targetKey);
}

/** Seed the route's acquisition clock in runtime fixtures. @internal */
export function recordMonitorAcquisition(
  store: object,
  workspacePath: string,
  monitorId: string,
  now: Date,
): void {
  const updated = storeWriter(store)
    .prepare(
      `
    UPDATE monitor_acquisition SET attempted_at_ms = ?, reservation = NULL, dispatching = 0
    WHERE workspace_path = ? AND monitor_id = ?
  `,
    )
    .run(now.getTime(), workspacePath, monitorId);
  if (!updated.changes)
    writeMonitorAcquisition(store, workspacePath, monitorId, '', now, null);
}

/**
 * Decode each route independently, including routes with no authored definition.
 * All rows are read up front: a caller can await between routes, and an open
 * query makes every write on this connection fail until it finishes.
 * @internal
 */
export function workspaceNotifyStates(
  store: object,
  workspacePath: string,
): {
  monitorId: string;
  state: PolicyNotifyState | InvalidNotifyStateError;
  lastObservationAt?: Date;
}[] {
  const client = storeWriter(store);
  // One snapshot: a batch another process releases must be seen either held or
  // with the timing and receipt of its release.
  return client.transaction(() => {
    const rows = client
      .prepare(
        'SELECT monitor_id, notify_state, last_observation_at FROM monitor_state WHERE workspace_path = ? ORDER BY monitor_id',
      )
      .all(workspacePath) as {
      monitor_id: string;
      notify_state: string;
      last_observation_at: number | null;
    }[];
    return rows.map((row) => {
      const monitorId = row.monitor_id;
      let state: PolicyNotifyState | InvalidNotifyStateError;
      try {
        state = readNotifyState(
          row.notify_state,
          monitorId,
          workspacePath,
          () => heldBatches(store).read({ monitorId, workspacePath }),
        );
      } catch (error) {
        if (!(error instanceof InvalidNotifyStateError)) throw error;
        state = error;
      }
      return {
        monitorId,
        state,
        ...(row.last_observation_at === null
          ? {}
          : {
              lastObservationAt: new Date(row.last_observation_at * 1000),
            }),
      };
    });
  })();
}

/** Read timestamps and tag diagnostics using the session-less event scope. @internal */
export function workspaceEventDiagnostics(
  store: object,
  workspacePath: string,
): {
  lastEvents: Map<string, Date>;
  eventTagErrors: NonNullable<MonitorDoctorReport['eventTagErrors']>;
} {
  const rows = storeWriter(store)
    .prepare(
      `
    SELECT id, monitor_id, workspace_path, created_at, tags FROM monitor_events
    WHERE (workspace_path = ? OR workspace_path IS NULL)
      AND monitor_id NOT LIKE ? AND monitor_id != ?
    ORDER BY sequence
  `,
    )
    .iterate(
      workspacePath,
      `${EPHEMERAL_MONITOR_ID_PREFIX}%`,
      POST_MONITOR_ID,
    ) as Iterable<{
    id: string;
    monitor_id: string;
    workspace_path: string | null;
    created_at: number;
    tags: string;
  }>;
  const lastEvents = new Map<string, Date>();
  const eventTagErrors: NonNullable<MonitorDoctorReport['eventTagErrors']> = [];
  for (const row of rows) {
    const timestamp = row.created_at * 1000;
    const lastEventAt = lastEvents.get(row.monitor_id);
    if (!lastEventAt || timestamp > lastEventAt.getTime()) {
      lastEvents.set(row.monitor_id, new Date(timestamp));
    }
    if (readEventTags(row.tags) === undefined) {
      eventTagErrors.push({
        eventId: row.id,
        monitorId: row.monitor_id,
        workspacePath: row.workspace_path,
        error: eventTagsError(row.id),
      });
    }
  }
  return { lastEvents, eventTagErrors };
}

/** Enumerate every persisted route for a declaration, including global owners' workspaces. @internal */
export function monitorStateRoutes(
  store: object,
  monitorId: string,
): (string | null)[] {
  // Only fixed schema columns are decoded; source and envelope data stay in the store.
  const rows = storeWriter(store)
    .prepare('SELECT workspace_path FROM monitor_state WHERE monitor_id = ?')
    .all(monitorId) as { workspace_path: string | null }[];
  return rows.map((row) => row.workspace_path);
}

/** The last committed event's place in materialization order. @internal */
export function latestEventSequence(store: object): number {
  const row = storeWriter(store)
    .prepare<
      [],
      { sequence: number | null }
    >('SELECT max(sequence) AS sequence FROM monitor_events')
    .get();
  return row?.sequence ?? 0;
}

/**
 * The latest observation time among one object's events up to `eventSequence`,
 * or -Infinity without one. A slow result can be stored after a newer one, so
 * the last event alone is not enough; the bound keeps a long history cheap.
 * @internal
 */
export function latestObjectEventMs(
  store: object,
  monitorId: string,
  workspacePath: string,
  objectKey: string,
  eventSequence: number,
): number {
  const row = storeWriter(store)
    .prepare<[string, string, string, number], { seconds: number | null }>(
      `SELECT max(created_at) AS seconds FROM (
         SELECT created_at FROM monitor_events
         WHERE monitor_id = ? AND workspace_path = ? AND object_key = ?
           AND sequence <= ?
         ORDER BY sequence DESC LIMIT 100)`,
    )
    .get(monitorId, workspacePath, objectKey, eventSequence);
  return row?.seconds == null ? -Infinity : row.seconds * 1_000;
}

/**
 * Learn private pacing identity on an existing scoped row without changing source
 * representation, observation clocks or accepted work. Caller owns the synchronous
 * writer boundary. UPDATE-only leaves a fresh scope absent until ordinary ingestion
 * establishes its first source baseline; an existing identity is never overwritten.
 * @internal
 */
export function learnNotifyPolicyIdentity(
  store: object,
  monitorId: string,
  workspacePath: string,
  policyKey: string,
): void {
  storeWriter(store)
    .prepare(
      "UPDATE monitor_state SET notify_state = json_set(COALESCE(notify_state, '{}'), '$.policyKey', ?) WHERE monitor_id = ? AND workspace_path = ? AND json_type(notify_state, '$.policyKey') IS NULL",
    )
    .run(policyKey, monitorId, workspacePath);
}

/**
 * Adopt an effective pacing edit on its existing scoped row without interpreting
 * or reserializing source-owned state. The caller's owned writer transaction also
 * contains every held event/projection/snapshot/cursor write: this update removes
 * retired holds and guards in that same commit. Only source ingestion/checkpoints
 * may replace the opaque baseline; a notify-only edit cannot create a state row
 * or change the next observation's previousState, fingerprint or scheduling clock.
 * @internal
 */
export function commitNotifyPolicyEdit(
  store: object,
  monitorId: string,
  workspacePath: string,
  notifyState: PolicyNotifyState,
): void {
  const {
    pendingDebounce: _debounce,
    pendingRollup: _rollup,
    ...timing
  } = notifyState;
  const result = storeWriter(store)
    .prepare(
      'UPDATE monitor_state SET notify_state = ? WHERE monitor_id = ? AND workspace_path = ?',
    )
    .run(JSON.stringify(timing), monitorId, workspacePath);
  if (result.changes !== 1) {
    throw new Error('Notify edit requires one existing scoped state row.');
  }
  heldBatches(store).write({ monitorId, workspacePath }, notifyState);
}
