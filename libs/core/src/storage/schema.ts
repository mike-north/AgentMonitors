import {
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const urgencyValues = ['low', 'normal', 'high'] as const;

export const agentSessionStatus = ['active', 'suspended', 'dormant'] as const;
export type AgentSessionStatus = (typeof agentSessionStatus)[number];

export const agentSessionRole = ['lead', 'subagent'] as const;

export type AgentSessionRole = (typeof agentSessionRole)[number];

/** Whether a hook identified the session's host process (002 §6.3). */
export const hostProcessEvidenceKind = ['identified', 'unknown'] as const;

export const agentSessions = sqliteTable('agent_sessions', {
  id: text('id').primaryKey(),
  adapter: text('adapter').notNull(),
  hostSessionId: text('host_session_id').notNull(),
  agentIdentity: text('agent_identity').notNull(),
  role: text('role', { enum: agentSessionRole }).notNull().default('lead'),
  workspacePath: text('workspace_path'),
  hookStatePath: text('hook_state_path').notNull(),
  // A verified transport binding, independent of the host adapter.
  controlSocketPath: text('control_socket_path'),
  threadId: text('thread_id'),
  status: text('status', { enum: agentSessionStatus }).notNull(),
  /** Host time of the latest explicit registration, if any (002 §6.1). */
  registeredAt: integer('registered_at', { mode: 'timestamp_ms' }),
  /** Host time of the explicit end that closed this session, if any. */
  closedAt: integer('closed_at', { mode: 'timestamp_ms' }),
  baselineAt: integer('baseline_at', { mode: 'timestamp' }).notNull(),
  lastActiveAt: integer('last_active_at', { mode: 'timestamp' }).notNull(),
  lastRecapAt: integer('last_recap_at', { mode: 'timestamp' }),
  dormantAt: integer('dormant_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  /**
   * The position this session took in the `monitor_events` materialization
   * order when it was first registered: reserved from that table's
   * AUTOINCREMENT counter, the same counter a retained observation reserves
   * its `admission_sequence` from. A retry completed later projects only into
   * sessions registered before the observation was admitted (002 §2.7), and
   * this comparison does not depend on second-resolution timestamps. Resuming
   * a session keeps its original position. NULL on sessions registered before
   * positions were reserved.
   */
  registrationSequence: integer('registration_sequence'),
  /**
   * Host-process evidence a hook recorded for this session (002 §6.3, schema
   * version 6). `host_process_kind` is NULL when no hook recorded any (a
   * headless `session open`, or a session registered before version 6).
   * `identified` rows carry the pid and its start identity; `unknown` rows
   * carry the reason in `host_process_detail`.
   */
  hostProcessKind: text('host_process_kind', {
    enum: hostProcessEvidenceKind,
  }),
  hostProcessPid: integer('host_process_pid'),
  hostProcessStartTime: text('host_process_start_time'),
  hostProcessDetail: text('host_process_detail'),
  hostProcessObservedAt: integer('host_process_observed_at', {
    mode: 'timestamp_ms',
  }),
  /**
   * The host surface that recorded an `identified` process (schema version 7),
   * such as `claude-code-cli`. Host loss is judged only for a surface on the
   * code-level verified list (002 §6.3).
   */
  hostProcessSurface: text('host_process_surface'),
  /**
   * When the daemon suspended the session for host loss, and when the
   * suspension expires (schema version 7, 002 §6.3). Both NULL unless
   * `status = 'suspended'`, except that retiring an expired suspension keeps
   * the expiry on the dormant row. The expiry is fixed at suspension, so what
   * `session list` advertises is what the sweep applies.
   */
  suspendedAt: integer('suspended_at', { mode: 'timestamp_ms' }),
  suspensionExpiresAt: integer('suspension_expires_at', {
    mode: 'timestamp_ms',
  }),
});

/**
 * Shared observation history. Persisted observation time is the primary event
 * order; a private SQLite sequence breaks equal-time ties across all writers.
 * Public event IDs remain stable references for projections and delivery state.
 */
export const monitorEvents = sqliteTable('monitor_events', {
  /** Acquisition clock for pacing; null for events written before it was recorded. */
  acquiredAt: integer('acquired_at_ms', { mode: 'timestamp_ms' }),
  sequence: integer('sequence').primaryKey({ autoIncrement: true }),
  id: text('id').notNull().unique(),
  workspacePath: text('workspace_path'),
  monitorId: text('monitor_id').notNull(),
  sourceName: text('source_name').notNull(),
  urgency: text('urgency', { enum: urgencyValues }).notNull(),
  title: text('title').notNull(),
  body: text('body').notNull().default(''),
  summary: text('summary').notNull().default(''),
  payload: text('payload').notNull().default('{}'),
  snapshotMetadata: text('snapshot_metadata').notNull().default('{}'),
  snapshotText: text('snapshot_text'),
  diffText: text('diff_text'),
  objectKey: text('object_key'),
  // The monitor's author-declared baseline strategy (G13/G10 PR-B, 002 §1.1.7),
  // persisted on the shared event so the per-recipient `net` collapse can run at
  // claim time without re-scanning monitor definitions. NULL on legacy rows
  // materialized before PR-B; treated as `incremental` (the default).
  baselineStrategy: text('baseline_strategy', {
    enum: ['incremental', 'net'],
  }),
  // Permission belongs to the event revision, not the current monitor.
  wakeOnDelivery: integer('wake_on_delivery', { mode: 'boolean' })
    .notNull()
    .default(false),
  queryScope: text('query_scope').notNull().default('{}'),
  tags: text('tags').notNull().default('[]'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  /**
   * Where this event's observation was admitted in the materialization order,
   * when that differs from `sequence`: set only on an event completed from the
   * retry outbox, to the position its retry reserved at admission (0 for a
   * retry admitted before positions were reserved). NULL on every event
   * materialized in its admitting span, whose admission position is its own
   * `sequence`. Supersession of a dropped observation compares admission, not
   * commit, so an older retry completed after a drop cannot clear it (002 §2).
   */
  admissionSequence: integer('admission_sequence'),
  // A content fingerprint of the parts of the monitor's definition that decide
  // what an event is (urgency, urgencyMax, body, name, watch minus scheduling
  // keys, shape, payload, baseline-strategy; 002 §5.3) at materialization time
  // (issue #451),
  // letting `monitor explain` detect a pending event that predates the
  // monitor's current definition without altering the event's own already-
  // correct urgency/title/body. NULL on legacy rows materialized before this
  // column existed.
  definitionFingerprint: text('definition_fingerprint'),
});

/**
 * Retained object artifacts. Public ULIDs identify snapshots; SQLite's private
 * sequence orders committed materializations across writers independently of
 * wall clocks. Rolled-back allocations have no durable ordering significance.
 */
export const monitorSnapshots = sqliteTable('monitor_snapshots', {
  sequence: integer('sequence').primaryKey({ autoIncrement: true }),
  id: text('id').notNull().unique(),
  workspacePath: text('workspace_path'),
  monitorId: text('monitor_id').notNull(),
  objectKey: text('object_key').notNull(),
  eventId: text('event_id').notNull(),
  content: text('content').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

export const materializationRetryStatus = ['pending', 'terminal'] as const;

/**
 * Durable observations that a source tick accepted but could not materialize.
 * Designed for drain-before-observe adoption so the runtime can preserve the
 * source cursor without losing failed siblings.
 */
export const materializationRetryOutbox = sqliteTable(
  'materialization_retry_outbox',
  {
    id: text('id').primaryKey(),
    workspacePath: text('workspace_path'),
    monitorId: text('monitor_id').notNull(),
    sourceName: text('source_name').notNull(),
    envelope: text('envelope').notNull(),
    envelopeBytes: integer('envelope_bytes').notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    status: text('status', { enum: materializationRetryStatus })
      .notNull()
      .default('pending'),
    nextAttemptAt: integer('next_attempt_at', { mode: 'timestamp' }),
    lastError: text('last_error'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
    /**
     * The position this observation took in the `monitor_events` materialization
     * order when it was admitted: reserved from that table's AUTOINCREMENT
     * counter in the admitting transaction, so it is strictly after every event
     * and drop committed before it and before every later one. Its completed
     * event carries it as `admission_sequence`. NULL on rows admitted before
     * positions were reserved.
     */
    admissionSequence: integer('admission_sequence'),
  },
);

/** Compact idempotency receipts for source-neutral external events (002 §15). @internal */
export const externalEventReceipts = sqliteTable(
  'external_event_receipts',
  {
    id: text('id').primaryKey(),
    workspaceIdentity: text('workspace_identity').notNull(),
    monitorId: text('monitor_id').notNull(),
    source: text('source').notNull(),
    upstreamEventId: text('upstream_event_id').notNull(),
    semanticHash: text('semantic_hash').notNull(),
    objectId: text('object_id').notNull(),
    objectSequence: integer('object_sequence').notNull(),
    eventKind: text('event_kind').notNull(),
    changeKind: text('change_kind', {
      enum: ['created', 'modified', 'deleted', 'descoped'],
    }).notNull(),
    occurredAt: text('occurred_at').notNull(),
    outcome: text('outcome', {
      enum: ['materialized', 'held', 'suppressed', 'stale', 'failed'],
    }).notNull(),
    eventIds: text('event_ids').notNull().default('[]'),
    attemptCount: integer('attempt_count').notNull().default(0),
    lastError: text('last_error'),
    nextAttemptAt: integer('next_attempt_at', { mode: 'timestamp' }),
    acceptedAt: integer('accepted_at', { mode: 'timestamp' }).notNull(),
    materializedAt: integer('materialized_at', { mode: 'timestamp' }),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    uniqueIndex('idx_external_event_receipt_key').on(
      table.workspaceIdentity,
      table.monitorId,
      table.source,
      table.upstreamEventId,
    ),
  ],
);

/** Highest accepted producer sequence for one external source object (002 §15). @internal */
export const externalObjectSequences = sqliteTable(
  'external_object_sequences',
  {
    id: text('id').primaryKey(),
    workspaceIdentity: text('workspace_identity').notNull(),
    monitorId: text('monitor_id').notNull(),
    source: text('source').notNull(),
    objectId: text('object_id').notNull(),
    highestSequence: integer('highest_sequence').notNull(),
    receiptId: text('receipt_id').notNull(),
    upstreamEventId: text('upstream_event_id').notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (table) => [
    uniqueIndex('idx_external_object_sequence_key').on(
      table.workspaceIdentity,
      table.monitorId,
      table.source,
      table.objectId,
    ),
  ],
);

/**
 * The per-recipient Interpret decision (G14, 002 §1.1.8). Recorded on
 * `session_event_state` because Interpret runs **right of the per-recipient
 * seam** — its verdict is per recipient, not the shared tick-level
 * `observation_history`. `deliver` = the agentic gate passed (or no gate);
 * `suppress` = the agentic gate judged the delta not substantive (no delivery);
 * `failed` = the AI tool errored and the runtime fell back to the deterministic
 * `rendered` artifact (best-effort, 002 §1.1.8).
 */
export const interpretDecisionValues = [
  'deliver',
  'suppress',
  'failed',
] as const;
export type InterpretDecision = (typeof interpretDecisionValues)[number];

/**
 * Durable mapping from a workspace request key to the original post ID.
 * @internal
 */
export const postRequests = sqliteTable('post_requests', {
  workspacePath: text('workspace_path').notNull(),
  requestKey: text('request_key').notNull(),
  eventId: text('event_id').notNull(),
});

export const sessionEventState = sqliteTable('session_event_state', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  eventId: text('event_id').notNull(),
  firstNotifiedAt: integer('first_notified_at', { mode: 'timestamp' }),
  // Start of the current durable claim cycle, independent of first-surfaced
  // history and recap metadata. Milliseconds preserve exact TTL boundaries.
  claimStartedAt: integer('claim_started_at_ms', { mode: 'timestamp_ms' }),
  acknowledgedAt: integer('acknowledged_at', { mode: 'timestamp' }),
  lastClaimAt: integer('last_claim_at', { mode: 'timestamp' }),
  // NULL identifies monitor work. Zero identifies a post with no ack policy.
  messageRetryMs: integer('message_retry_ms'),
  messageMaxResurfaces: integer('message_max_resurfaces').notNull().default(0),
  messageClaims: integer('message_claims').notNull().default(0),
  messageDueAtMs: integer('message_due_at_ms'),
  lastClaimLifecycle: text('last_claim_lifecycle'),
  // The PER-RECIPIENT delta (G10, 002 §1.1.2): the diff of this event's shaped
  // artifact against THIS session's own baseline cursor at projection time.
  // Right of the Pace→Diff seam, so two sessions at divergent baselines record
  // different spans from the SAME shared `monitor_events` row. `NULL` for a
  // baseline event (no prior to diff) and for legacy rows materialized before
  // G10 — delivery/explain fall back to the shared `monitor_events.diff_text`.
  diffText: text('diff_text'),
  // Per-recipient Interpret verdict (G14, 002 §1.1.8); absent for the deterministic
  // forms that never invoke Interpret. `interpret_reason` is the agentic-gate
  // suppression reason or the fallback-failure detail; `interpret_digest` is the
  // delivered cheap digest when the decision is `deliver`.
  interpretDecision: text('interpret_decision', {
    enum: interpretDecisionValues,
  }),
  interpretReason: text('interpret_reason'),
  interpretDigest: text('interpret_digest'),
  // The per-recipient `net` collapse marker (G10 PR-B, 002 §1.1.7). When a `net`
  // monitor's recipient claims a multi-event catch-up span for one object, the
  // newest event is delivered and the older intermediates are recorded
  // CLAIMED-BUT-SUPPRESSED here: the row is retained (so the collapse stays
  // explainable via `monitor explain`, 002 §10.7) but excluded from delivery
  // (unread/pending/recap). Set at claim time alongside `first_notified_at`.
  netSuppressedAt: integer('net_suppressed_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

/**
 * Per-monitor runtime state: the source plugin's change-detection baseline
 * (`source_state`), notify/debounce/rollup timing (`notify_state`), and the last
 * completed-tick timestamp. Keyed by `(monitor_id, workspace_path)` — NOT
 * `monitor_id` alone — because the same monitor id can exist in unrelated
 * workspaces sharing one global DB (issue #345 / #307): keying by id alone let
 * one workspace's file-fingerprint baseline leak into another, so a second
 * project reusing the default `my-first-monitor` id reported changes for files
 * that only ever existed in the first. Uses a surrogate `id` PK plus a UNIQUE
 * index on `(monitor_id, COALESCE(workspace_path, ''))` (db.ts) so the NULL
 * (global) scope stays single-rowed — the same pattern as `session_object_cursor`.
 */
export const monitorState = sqliteTable('monitor_state', {
  id: text('id').primaryKey(),
  monitorId: text('monitor_id').notNull(),
  workspacePath: text('workspace_path'),
  lastObservationAt: integer('last_observation_at', { mode: 'timestamp' }),
  lastFingerprint: text('last_fingerprint'),
  sourceState: text('source_state').notNull().default('{}'),
  notifyState: text('notify_state').notNull().default('{}'),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

/**
 * The PER-RECIPIENT baseline cursor (G10, 002 §1.1.2). One row per
 * `(session_id, monitor_id, object_key, workspace_path)`: the last shaped
 * artifact this recipient was caught up to, the anchor its per-recipient Diff
 * spans FROM. Lives in the same durable SQLite DB so cursors survive a daemon
 * restart/reboot (002 §3, BP1); session-keyed so isolation is structural (one
 * session advancing its cursor never moves another's).
 *
 * `baseline_content` is DENORMALIZED (the full artifact text, not just a
 * snapshot id) so a recipient's baseline is prune-immune: pruning
 * `monitor_snapshots` history can never strand a cursor without a baseline to
 * diff against. `baseline_snapshot_id` records which event/snapshot the baseline
 * came from for diagnosis.
 *
 * Seed/advance rules (decided): materialization SEEDS a cursor only when none
 * exists (new recipient = caught up to the pre-event state); it never advances
 * an existing one. `markClaimed` advances the cursor to the artifact of the
 * newest event the recipient just claimed for that object, and only when that
 * event is later in the stable event order (`created_at`, then the private
 * `monitor_events.sequence`) than the event the cursor already stands at — a
 * claim of older events never moves a cursor backward. Cursors persist across
 * dormancy — a resuming session keeps its cursors.
 *
 * `baseline_event_created_at` / `baseline_event_sequence` are the stable order
 * position of the event the baseline came from, copied from `monitor_events`
 * so the comparison survives that event's removal. Both are NULL when the
 * baseline is the state BEFORE the recipient's first projected event (a seed
 * from the prior snapshot) or for a cursor written before these columns
 * existed whose baseline event is gone: such a cursor has no position, and any
 * claim advances it.
 */
export const sessionObjectCursor = sqliteTable('session_object_cursor', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  monitorId: text('monitor_id').notNull(),
  objectKey: text('object_key').notNull(),
  workspacePath: text('workspace_path'),
  baselineSnapshotId: text('baseline_snapshot_id'),
  baselineContent: text('baseline_content').notNull().default(''),
  baselineEventCreatedAt: integer('baseline_event_created_at', {
    mode: 'timestamp',
  }),
  baselineEventSequence: integer('baseline_event_sequence'),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

/**
 * The lifecycle status of an ephemeral (agent-declared, session-scoped) monitor
 * (007 §4.4). `active` — declared and evaluated on the normal runtime tick;
 * `reaped` — its declaring session ended/went dormant or it was cancelled, so it
 * is no longer observed. A reaped record is retained (never resurrected) so a
 * later restart cannot re-arm it (007 §4.4: "a restart after the session has
 * ended does not resurrect it").
 */
export const ephemeralMonitorStatus = ['active', 'reaped'] as const;

/**
 * An **ephemeral monitor** (007 §4): an agent-declared, session-scoped monitor
 * handled by the SAME daemon and pipeline as a persistent `MONITOR.md` monitor
 * (AP7). Unlike a persistent monitor it has no directory — its definition lives
 * here, durably, keyed to the declaring session, so it survives a daemon restart
 * while that session lives (007 §4.4, PP1). Its `id` is the namespaced runtime
 * identity `ephemeral:<sessionId>/<ulid>` (007 §4.3): a directory-derived
 * persistent id is a single path segment and cannot contain `/`, so an ephemeral
 * id (which always does) can never collide with one.
 */
export const ephemeralMonitors = sqliteTable('ephemeral_monitors', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  workspacePath: text('workspace_path'),
  sourceName: text('source_name').notNull(),
  // The source-`scopeSchema`-valid scope config (JSON), validated by the same
  // `validateScope` path as `agentmonitors validate` at declaration time
  // (007 §4.2) so an ephemeral monitor cannot express a config a persistent one
  // could not.
  scope: text('scope').notNull().default('{}'),
  // The authored urgency band: `urgency` is the low bound (base) and
  // `urgencyMax` the high bound — the same flattened representation
  // `MonitorFrontmatter` carries (002 §4.1). Equal for a scalar urgency.
  urgency: text('urgency', { enum: urgencyValues }).notNull(),
  urgencyMax: text('urgency_max', { enum: urgencyValues }).notNull(),
  // Free-text handling guidance that becomes the monitor's body, surfaced
  // verbatim on delivery so the reminder arrives with the agent's own
  // instruction attached (007 §4.2).
  instruction: text('instruction').notNull().default(''),
  displayName: text('display_name'),
  status: text('status', { enum: ephemeralMonitorStatus })
    .notNull()
    .default('active'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  reapedAt: integer('reaped_at', { mode: 'timestamp' }),
});

/**
 * A durable, self-expiring instruction to erase every event a given
 * `(monitor_id, object_key)` materializes — now or on any later tick — until
 * `expires_at` (issue #414). `verify --use-workspace-daemon` installs one for
 * its OWN throwaway scratch file the instant it has proven delivery: it retracts
 * the create event immediately and, rather than BLOCKING a full poll interval
 * for the file's deletion to re-materialize (the #407 approach that doubled
 * verify's runtime), leaves this tombstone so the daemon auto-retracts the
 * pending `File deleted: agentmonitors-verify-…` on the very tick it appears —
 * before any later session can observe it (preserving #407's no-leak guarantee).
 *
 * Safe to sweep BY KEY (unlike {@link monitorEvents} retraction, which deletes
 * by explicit id) because the `object_key` is verify's unique per-run scratch
 * path (`…/agentmonitors-verify-<token><ext>`) — a synthetic file no real
 * monitored object ever shares — so a key-scoped retraction can never touch a
 * real event. `expires_at` bounds the tombstone's life so an interrupted run
 * (or a delete that never comes) leaves nothing permanent: the daemon purges it
 * once expired.
 */
export const objectEventSuppressions = sqliteTable(
  'object_event_suppressions',
  {
    id: text('id').primaryKey(),
    monitorId: text('monitor_id').notNull(),
    objectKey: text('object_key').notNull(),
    workspacePath: text('workspace_path'),
    // Why the tombstone exists — currently only verify's scratch cleanup. A named
    // reason keeps a future diagnostic (`doctor`) able to explain a stray entry.
    reason: text('reason').notNull().default('verify-scratch'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  },
);

/** Why a verify artifact's cleanup authority took effect. */
export const verifyArtifactCleanupCauses = [
  'owner-request',
  'owner-inactive',
] as const;

/**
 * Durable, exact ownership of one synthetic artifact a `verify` run creates
 * against a persistent workspace daemon (issue #562). The run registers the row
 * **before** creating its scratch file, so the daemon knows the file is
 * verify's own even if the run is killed before any event projects.
 *
 * While the owner session is active and has not asked for cleanup, events for
 * the key flow normally: that is verify's proof delivery. Once cleanup takes
 * effect (`cleanup_requested_at` set, or the owner session is no longer
 * active), the runtime filters this exact `(workspace_path, monitor_id,
 * object_key)` at the incoming-observation and held-emission boundaries, so no
 * later session receives the artifact.
 *
 * Rows have no expiry and are never retired automatically: recovery can be
 * delayed arbitrarily and no source signal proves it has finished. Only verify
 * registration creates rows, one per run (`run_id` is the run's random token,
 * which the scratch file name also carries), so growth is bounded by the
 * number of `--use-workspace-daemon` runs. Retaining retired keys is also what
 * prevents another run from reusing one.
 */
export const verifyArtifacts = sqliteTable('verify_artifacts', {
  runId: text('run_id').primaryKey(),
  ownerSessionId: text('owner_session_id').notNull(),
  workspacePath: text('workspace_path').notNull(),
  monitorId: text('monitor_id').notNull(),
  objectKey: text('object_key').notNull(),
  registeredAt: integer('registered_at', { mode: 'timestamp' }).notNull(),
  /** First moment cleanup authority was recorded; never cleared. */
  cleanupRequestedAt: integer('cleanup_requested_at', { mode: 'timestamp' }),
  cleanupCause: text('cleanup_cause', { enum: verifyArtifactCleanupCauses }),
});

export const observationHistory = sqliteTable('observation_history', {
  id: text('id').primaryKey(),
  monitorId: text('monitor_id').notNull(),
  // The observing daemon's workspace (issue #345 / #307). NULL on legacy rows
  // written before the column existed; scoped explain/history queries filter by
  // exact workspace so a same-id monitor in another workspace cannot leak its
  // audit trail into this one.
  workspacePath: text('workspace_path'),
  sourceName: text('source_name').notNull(),
  observationData: text('observation_data').notNull().default('{}'),
  result: text('result', {
    enum: [
      'triggered',
      'suppressed',
      'no-change',
      'no-files-matched',
      'errored',
      'rebaselined',
    ],
  }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  /**
   * Set only on an unretained-admission drop row (002 §2): the dropped
   * observation's raw `objectKey`, matched exactly against
   * `monitor_events.object_key`. NULL on a drop of an observation without a
   * string object key, and on every other row.
   */
  unretainedObjectKey: text('unretained_object_key'),
  /**
   * Set only on a drop row, and what marks it as one: the high-water mark of
   * the `monitor_events` materialization order (its AUTOINCREMENT counter,
   * which also covers positions reserved by retained retries) when the drop
   * was recorded, read inside the admitting transaction. An event for the same
   * monitor, workspace and object key whose observation was admitted above it
   * (`admission_sequence`, else `sequence`) supersedes the drop. Event
   * `created_at` is observation time, not admission order, so it cannot order
   * an event against a history row.
   */
  unretainedEventWatermark: integer('unretained_event_watermark'),
});
