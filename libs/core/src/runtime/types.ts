/** Shared runtime contracts for durable monitor work, session delivery, and diagnostics. */
import type {
  MonitorDefinition,
  NotifyConfig,
  Urgency,
} from '../schema/types.js';
import type { ephemeralMonitorStatus } from '../storage/schema.js';
import type { Observation, SourceHealthProblem } from '../observation/types.js';
import type { HostProcessEvidence } from '../process/host-process.js';
import type { ExternalEventEnvelope } from '../external-ingress/contract.js';
import type { DuplicateMonitorId } from '../parser/scan-monitors.js';
import { schedulingDefaults } from './scheduling-defaults.js';

export type AgentLifecycleEvent =
  | 'session-opened'
  | 'session-dormant'
  | 'turn-interruptible'
  | 'turn-ended'
  | 'turn-idle'
  | 'pre-compact'
  | 'post-compact';

export type DeliveryLifecycle =
  | 'turn-interruptible'
  | 'turn-idle'
  | 'post-compact';

export type AgentSessionRole = 'lead' | 'subagent';
export type AgentSessionStatus = 'active' | 'suspended' | 'dormant';
export type DeliveryMode = 'delivery' | 'recap';
export type UrgencyCounts = Record<Urgency, number>;

/**
 * A transport endpoint and its verified target for one session and workspace.
 *
 * @public
 */
export interface TransportBinding {
  controlSocketPath: string;
  threadId: string;
}

export interface OpenSessionInput {
  /** Set a verified binding, clear it with null, or omit it to preserve an unchanged workspace binding. */
  transportBinding?: TransportBinding | null;
  adapter: string;
  hostSessionId: string;
  workspacePath?: string;
  role?: AgentSessionRole;
  agentIdentity: string;
  hookStatePath: string;
  /**
   * The host process a hook identified for this session, or why it could not
   * (002 §6.3). Omit it to keep what the session already recorded: a headless
   * `session open` has no host process and never records one.
   */
  hostProcess?: HostProcessEvidence;
  /**
   * Host time of an explicit registration, such as a SessionStart hook. Only a
   * registration later than the session's recorded end reopens an ended
   * session; an open without it never does (002 §6.1).
   */
  registeredAt?: Date;
}

/**
 * A session's recorded host-process evidence and when a hook recorded it
 * (002 §6.3). Absent on sessions no hook has registered, such as a headless
 * `session open`, and on sessions registered before it was recorded.
 *
 * @public
 */
export type HostProcessRecord = HostProcessEvidence & {
  readonly observedAt: Date;
};

export interface AgentSessionRecord {
  /** Verified endpoint and target; absence leaves delivery to other surfaces. */
  transportBinding?: TransportBinding;
  id: string;
  adapter: string;
  hostSessionId: string;
  agentIdentity: string;
  role: AgentSessionRole;
  workspacePath?: string;
  hookStatePath: string;
  /** The session's host-process evidence, when a hook recorded it (002 §6.3). */
  hostProcess?: HostProcessRecord;
  status: AgentSessionStatus;
  baselineAt: Date;
  lastActiveAt: Date;
  lastRecapAt?: Date;
  dormantAt?: Date;
  /** When the daemon suspended the session for host loss (002 §6.3). */
  suspendedAt?: Date;
  /** When the suspension expires and retires the session, fixed at suspension (002 §6.3). */
  suspensionExpiresAt?: Date;
  /** Host time of the explicit end that closed this session (002 §6.1). */
  endedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * The lifecycle status of an ephemeral monitor (007 §4.4), derived from the
 * single source of truth — the drizzle column enum {@link ephemeralMonitorStatus}
 * — so the persisted values and this public type cannot drift.
 */
export type EphemeralMonitorStatus = (typeof ephemeralMonitorStatus)[number];

/**
 * Reserved id prefix for ephemeral (agent-declared) monitors (007 §4.3). Every
 * ephemeral id is `ephemeral:<sessionId>/<ulid>` — it always contains a `/`,
 * which a directory-derived persistent monitor id (a single path segment) never
 * can, so an ephemeral id is structurally incapable of colliding with a
 * persistent one (SP2). The prefix keeps `monitor_events.monitor_id`,
 * `monitor explain`, and `queryScope` filtering unambiguously namespaced, and
 * lets a store-level query recognise an ephemeral event by its `monitor_id`
 * alone (e.g. to keep an ephemeral event out of an unscoped read, 007 §4.6).
 */
export const EPHEMERAL_MONITOR_ID_PREFIX = 'ephemeral:';

/**
 * A durable ephemeral-monitor record (007 §4): an agent-declared, session-scoped
 * monitor stored in the daemon's durable store so it survives a restart while the
 * declaring session lives (007 §4.4). `id` is the namespaced runtime identity
 * `ephemeral:<sessionId>/<ulid>` (007 §4.3).
 */
export interface EphemeralMonitorRecord {
  id: string;
  sessionId: string;
  workspacePath: string | null;
  sourceName: string;
  /** The source-`scopeSchema`-valid scope config (007 §4.2). */
  scope: Record<string, unknown>;
  /** The authored urgency band's low bound (base effective urgency). */
  urgency: Urgency;
  /** The authored urgency band's high bound (equals `urgency` for a scalar). */
  urgencyMax: Urgency;
  /**
   * Free-text handling guidance — the monitor's body-instructions (007 §4.2),
   * mirroring a persistent monitor's markdown body. It is used as the delivered
   * event body (`DeliveryEventSummary.body`, 002 §9.1) only as a **fallback**:
   * an observation that carries its own `body` overrides it
   * (`observation.body ?? monitor.instructions`), so it is not always what is
   * surfaced on delivery.
   */
  instruction: string;
  displayName?: string;
  status: EphemeralMonitorStatus;
  createdAt: Date;
  updatedAt: Date;
  reapedAt?: Date;
}

/**
 * Input to {@link AgentMonitorRuntime.declareEphemeralMonitor} (007 §4.2). The
 * declaration binds to the resolved AgentMon session `sessionId`; its scope is
 * validated by the same `validateScope` path as `agentmonitors validate`.
 */
export interface DeclareEphemeralMonitorInput {
  /** The declaring (bound) AgentMon session id (007 §4.2). */
  sessionId: string;
  /** A registered source name (003). */
  source: string;
  /** The source-specific scope config (validated against the source schema). */
  scope: Record<string, unknown>;
  /**
   * Authored urgency — a scalar (`normal`) or a band (`normal..high`). Defaults
   * to `normal`, matching persistent monitors (007 §4.2).
   */
  urgency?: string;
  /** Free-text handling guidance that becomes the monitor's body (007 §4.2). */
  instruction?: string;
  /** Optional human-readable display name. */
  displayName?: string;
}

/** State of a post in its recipient's event list. */
export type MessageState =
  | 'pending'
  | 'delivered'
  | 'resurfaced'
  | 'needs-attention'
  | 'acked';

/** A post and its optional per-message acknowledgement policy. */
export interface PostMessageInput {
  sessionId: string;
  body: string;
  /** A workspace-scoped key for recovering the original event ID on retry. */
  key?: string | undefined;
  /** Pin a keyed post to this registered workspace. An empty string selects the global scope. */
  workspacePath?: string | undefined;
  requireAck?: boolean | undefined;
  resurfaceAfterMs?: number | undefined;
  maxResurfaces?: number | undefined;
}

export interface MonitorEventRecord {
  /** Source acquisition instant for pacing. Absent on legacy events, and on non-poll events unless they follow a clock step (002 §1.1.7). */
  acquiredAt?: Date | null;
  /** Permission captured from the monitor revision; absent permission is false. */
  wakeOnDelivery?: boolean;
  /** Present on posted messages in a session-scoped event list. */
  messageState?: MessageState;
  id: string;
  workspacePath: string | null;
  monitorId: string;
  sourceName: string;
  urgency: Urgency;
  title: string;
  body: string;
  summary: string;
  payload: unknown;
  snapshotMetadata: unknown;
  snapshotText: string | null;
  diffText: string | null;
  objectKey: string | null;
  /**
   * The monitor's author-declared baseline strategy at materialization time
   * (G13/G10 PR-B, 002 §1.1.7), persisted on the shared event so the
   * per-recipient `net` collapse runs at claim without re-scanning monitors.
   * `null` on legacy rows materialized before PR-B — treated as `incremental`.
   */
  baselineStrategy: 'incremental' | 'net' | null;
  queryScope: Record<string, string | string[]>;
  /** Empty when `tagsError` reports an unreadable persisted cell. */
  tags: string[];
  /** Diagnostic for a malformed tags cell on an event returned in history. */
  tagsError?: string;
  createdAt: Date;
  /**
   * A short content fingerprint of the parts of the monitor's definition that
   * decide what an event is (`urgency`, `urgencyMax`, the body, `name`, `watch`
   * except scheduling keys such as `interval`, `shape`, `payload` and
   * `baseline-strategy`; 002 §5.3) AS IT WAS at materialization time
   * (issue #451), computed by {@link definitionFingerprint} over the same
   * `StoredObservationEnvelope.monitor` snapshot `urgency`/`title`/`body` were
   * already captured from — never recomputed from the live monitor at delivery
   * time. Lets a diagnostic (`monitor explain`) compare a pending event's
   * fingerprint against the CURRENT monitor's fingerprint and say "this pending
   * event predates the current definition" without re-deriving or altering the
   * event's own already-correct `urgency`/`title`/`body`. `null` on legacy rows
   * materialized before this field existed — treated as "unknown", never
   * flagged as stale (no false positive from an absent baseline). Optional on
   * WRITE (`insertEvent` input) — a caller that doesn't compute one (tests,
   * or a future writer that predates this field) simply omits it and the row
   * persists NULL — but always present (possibly `null`) on READ.
   */
  definitionFingerprint?: string | null;
  /**
   * The requesting session's delivery state for this event (002 §7):
   * `unread` (pending: never claimed or its claim cycle expired), `claimed`
   * (a live monitor claim cycle or a delivered post awaiting acknowledgement),
   * or `acknowledged`. Only present
   * when the query was session-scoped (`EventQuery.sessionId` set) — a
   * global/unscoped `listEvents()` call has no single session's state to
   * report, so this is `undefined` in that case. The CLI's unread filter
   * matches an unacknowledged event and therefore includes
   * claimed-but-unacknowledged events (002 §7); this field lets a caller tell
   * pending work apart from a live claim. Expiry never acknowledges (002 §7.1).
   */
  deliveryState?: MonitorDeliveryState;
}

export interface DeliveryEventSummary {
  /** Producer workspace for diagnostics. Null is global and omission leaves scope unknown. */
  workspacePath?: string | null;
  /** Event permission only; a reservation must account for every row before waking. */
  wakeOnDelivery?: boolean;
  eventId: string;
  monitorId: string;
  title: string;
  /**
   * The recipient-visible summary (G14, 002 §1.1.8): the Interpret digest when
   * one was produced for this recipient's delta, otherwise the deterministic
   * `MonitorEventRecord.summary` → `body` → `title` fallback chain
   * (`recipientSummary` in `service.ts`). A digest is a **prose reading of the
   * change**, not necessarily the object's identity — for a `prose`-form
   * monitor watching many objects, two distinct objects can legitimately
   * produce indistinguishable or identity-free digest text. Transports that
   * need to name WHICH object an event is about (e.g. a multi-object source
   * delivering under one shared authored title, 002 §5.4) MUST use {@link
   * objectDetail}, not this field.
   */
  summary: string;
  /**
   * The deterministic per-object source detail (`MonitorEventRecord.summary`,
   * never replaced by an Interpret digest): what names the specific object
   * this event is about, independent of any agentic summarization. Always
   * populated by the runtime (`toDeliveryEventSummary`) for a real delivery;
   * optional here only so a hand-constructed `DeliveryEventSummary` (e.g. in a
   * test) may omit it. A transport rendering per-object identity — such as
   * `buildEventBlock`'s detail line — MUST prefer this over {@link summary},
   * since `summary` can be an Interpret digest that carries no object
   * identity at all (issue #449 review).
   */
  objectDetail?: string;
  urgency: Urgency;
  createdAt: string;
  /**
   * The monitor's body-instructions for this event (from `MonitorEventRecord.body`,
   * which is the monitor's markdown body / `observation.body`). Carries what the
   * agent should DO when the monitor fires, so a delivery transport can surface the
   * instructions, not just the title/summary.
   */
  body: string;
  /**
   * The change summary for this event — what actually changed at the observed
   * source (a file diff, an API-body diff, a command-output diff). Carries the
   * concrete evidence the monitor fired on, so a delivery transport can surface
   * *what changed*, not just the title and the author's instructions.
   *
   * This is the **recipient-specific** delta (`session_event_state.diff_text`,
   * G10 / 002 §1.1.2): the diff THIS recipient's own baseline cursor produces
   * against the shared observation, not necessarily the shared latest-snapshot
   * delta on `MonitorEventRecord.diffText`. Two sessions at divergent cursors
   * receive different (correct) spans from the same shared event — a session
   * last seen two observations ago receives the full multi-observation span,
   * while a caught-up session receives only the latest delta (session
   * isolation, issue #436). The shared `MonitorEventRecord.diffText` is used
   * only as a **legacy fallback** for a pre-G10 row whose per-recipient column
   * is `null` (mirrors `perRecipientDiffsForSession`'s own contract).
   *
   * Optional: absent when the event carried no diff at all (neither the
   * per-recipient nor the shared value is present). Transports that surface it
   * MUST bound it — a raw diff can be arbitrarily large and the render lands in
   * the agent's context window.
   */
  diffText?: string;
  /**
   * The newly observed value, present only on a `high`-urgency `command-poll`
   * or `api-poll` event that has no `diffText`, such as the first change after
   * the source baseline. At most 4096 UTF-16 code units, cut at a code-point
   * boundary; {@link currentValueTruncated} says whether it was cut. This is
   * remote content, so a transport MUST frame it so that it cannot pass for the
   * transport's own text, and bounds it like the diff.
   */
  currentValue?: string;
  /** Present (`true`) only when {@link currentValue} was cut at its bound. */
  currentValueTruncated?: boolean;
  /**
   * Present when the session has a later event for the same object, so this
   * event is not the object's latest recorded state (002 §9.5). Names the
   * newest one. It is a pointer, not a delivery: that event keeps its own
   * delivery state. A transport MUST render it with the event.
   */
  newerEvent?: DeliveryNewerEvent;
}

/** The newest event recorded for a delivered event's object (002 §9.5). */
export interface DeliveryNewerEvent {
  eventId: string;
  /**
   * What the newer event reports, on one line and at most 200 UTF-16 code
   * units. This is source content, so a transport MUST sanitize it.
   */
  summary: string;
}

export interface DeliveryClaim {
  sessionId: string;
  mode: DeliveryMode;
  urgency?: Urgency;
  lifecycle: DeliveryLifecycle;
  message: string;
  unreadCounts: SessionUnreadCounts;
  events: DeliveryEventSummary[];
  /**
   * The coalesced normal-urgency reminder text (issue #441 cross-monitor
   * coalescing), present ONLY when a due normal reminder was folded into this
   * `events`-carrying settled-high batch — i.e. `message` was extended with
   * this same text, and the caller (`claimDelivery`/`commitDelivery`) claimed
   * the coalesced normal rows alongside the surfaced high events. `undefined`
   * for every other claim (a plain high batch, a standalone reminder, or a
   * recap), and never populated on a claim where `events` is empty (that
   * shape already carries the reminder in `message`).
   *
   * `events` and `message` carry NO representation of this text on their own
   * — `events` holds only high-urgency `DeliveryEventSummary` rows, and a
   * body-injection transport (the hook-deliver and channel renderers) never
   * reads `message` when `events.length > 0`. A bounded transport MUST render
   * this field explicitly whenever it is present, or the coalesced normal
   * rows are claimed but never actually surfaced anywhere — a
   * claimed-set-equals-rendered-set violation (006 §5.5).
   */
  coalescedReminder?: string;
  /**
   * The number of normal-urgency rows folded into this claim alongside
   * `coalescedReminder` (issue #441 cross-monitor coalescing) — i.e.
   * `normalPending.length` from `decideDelivery`'s coalescing branch. Present
   * ONLY when `coalescedReminder` is set; `undefined` otherwise.
   *
   * The claimed set for a coalesced delivery is `events.length + coalescedNormalCount`
   * (the surfaced high events PLUS the folded-in normal rows), not
   * `events.length` alone — `events` carries only the high-urgency summaries
   * (PR #456 review). A transport reporting a claimed-set count
   * (e.g. a channel tag's `event_count`) MUST include this term whenever
   * `coalescedReminder` is present, or it under-reports the set actually
   * claimed and risks inviting a scoped ack that leaves the coalesced normal
   * rows claimed-but-unacknowledged.
   */
  coalescedNormalCount?: number;
}

/**
 * An uncommitted delivery reservation (006 §4, issue #300): the {@link
 * DeliveryClaim} a transport should surface, plus an opaque `reservationId` it
 * commits (after a successful surface) or releases (on a failed/disconnected
 * push). Reserving leases the underlying rows — hiding them from the hook
 * transport's claim so the two do not double-surface (006 §4.5) — WITHOUT
 * marking them claimed. The claim (`firstNotifiedAt`, "was surfaced") is written
 * only at commit; a release returns the rows to the hook path. The rows stay
 * unacknowledged throughout (BP2).
 */
export interface DeliveryReservation {
  reservationId: string;
  claim: DeliveryClaim;
  /** Wake consent for the entire leased row set, including rows represented by reminders. */
  canWake: boolean;
  /** Epoch milliseconds when the reservation ceases to exclude competing surfaces. */
  expiresAt: number;
}

export interface EventQuery {
  sessionId?: string;
  monitorId?: string;
  urgency?: Urgency;
  tags?: string[];
  scope?: Record<string, string>;
  objectKey?: string;
  unreadOnly?: boolean;
  sinceBaseline?: boolean;
  since?: Date;
  /**
   * Restrict results to events from this workspace and workspace-agnostic
   * (`workspacePath === null`) events. Callers such as `monitor explain` scope
   * by workspace because the shared fallback can hold events from several
   * workspaces with the same monitor ID.
   */
  workspacePath?: string;
}

export type MonitorExplainStageId =
  | 'definition'
  | 'scheduling'
  | 'observation'
  | 'notify'
  | 'materialization'
  | 'delivery';

/**
 * The status of a single monitor-explain pipeline stage.
 *
 * - `ok` — the stage completed and produced the signal the next stage needs.
 * - `pending` — the stage is intentionally holding (e.g. debounce/throttle), or
 *   has not run yet because an upstream stage has not produced its input.
 * - `healthy` — the stage ran successfully and the *correct* outcome was "no
 *   work to do" (the watched target genuinely did not change). This is an
 *   affirmative, not-a-bug outcome (issue #94) and is rendered distinctly from
 *   both `ok` (signal delivered) and `failure` (a real fault).
 * - `failure` — a real fault: the source errored, the definition is invalid, the
 *   daemon is down, or an expected projection is missing.
 */
export type MonitorExplainStageStatus =
  | 'ok'
  | 'pending'
  | 'healthy'
  | 'failure';

export interface MonitorExplainStage {
  id: MonitorExplainStageId;
  label: string;
  status: MonitorExplainStageStatus;
  reason: string;
  details?: Record<string, unknown>;
}

export type MonitorDeliveryState = 'unread' | 'claimed' | 'acknowledged';

/**
 * The per-recipient Interpret verdict recorded on a projection (G14, 002 §1.1.8):
 * `deliver` — the agentic gate passed (or no gate) and a digest was produced;
 * `suppress` — the agentic gate judged the delta not substantive, so no delivery;
 * `failed` — the AI tool errored and the runtime fell back to the deterministic
 * `rendered` artifact (best-effort).
 */
export type InterpretDecision = 'deliver' | 'suppress' | 'failed';

/**
 * A per-recipient baseline cursor (G10, 002 §1.1.2): the last shaped artifact a
 * given session was caught up to for one `(monitorId, objectKey, workspacePath)`
 * object. The recipient's Diff stage spans FROM `baselineContent`.
 * `baselineContent` is denormalized (prune-immune); `baselineSnapshotId` records
 * which event/snapshot the baseline came from, for diagnosis.
 */
export interface SessionObjectCursorRecord {
  sessionId: string;
  monitorId: string;
  objectKey: string;
  workspacePath: string | null;
  baselineSnapshotId: string | null;
  baselineContent: string;
  updatedAt: Date;
}

export interface MonitorDeliveryProjection {
  eventId: string;
  sessionId: string;
  sessionRole: AgentSessionRole;
  sessionStatus: AgentSessionStatus;
  deliveryState: MonitorDeliveryState;
  workspacePath: string | null;
  createdAt: Date;
  firstNotifiedAt?: Date;
  lastClaimAt?: Date;
  lastClaimLifecycle?: string;
  acknowledgedAt?: Date;
  /**
   * The PER-RECIPIENT delta for this projection (G10, 002 §1.1.2): the diff of
   * the shared event's artifact against THIS session's own baseline cursor.
   * Absent for a baseline event (nothing to diff) and for legacy rows
   * materialized before G10 — consumers fall back to the shared
   * `MonitorEventRecord.diffText` in that case.
   */
  diffText?: string;
  /** The per-recipient Interpret verdict (G14), absent for non-`prose` deliveries. */
  interpretDecision?: InterpretDecision;
  /** The agentic-gate suppression reason or the fallback-failure detail. */
  interpretReason?: string;
  /** The delivered cheap digest when `interpretDecision` is `deliver`. */
  interpretDigest?: string;
  /**
   * Set when this projection was CLAIMED-BUT-SUPPRESSED by the per-recipient
   * `net` collapse (G10 PR-B, 002 §1.1.7): an older intermediate of a `net`
   * monitor's catch-up span whose newest sibling was delivered instead. The row
   * is retained so the collapse stays explainable, but it was never surfaced to
   * a transport.
   */
  netSuppressed?: boolean;
}

export interface MonitorExplainInput {
  monitorId: string;
  monitorsDir: string;
  workspacePath?: string;
  historyLimit?: number;
  eventLimit?: number;
  now?: Date;
}

export interface MonitorExplainReport {
  monitorId: string;
  generatedAt: Date;
  monitor?: {
    id: string;
    displayName: string;
    filePath: string;
    sourceName: string;
    urgency: Urgency;
  };
  stages: MonitorExplainStage[];
  verdict: {
    status: MonitorExplainStageStatus;
    stage: MonitorExplainStageId;
    reason: string;
  };
  observations: ObservationHistoryRecord[];
  events: MonitorEventRecord[];
  projections: MonitorDeliveryProjection[];
  leadSessions: AgentSessionRecord[];
  /**
   * Durable materialization work still pending or terminal for this monitor.
   * Optional for compatibility with reports returned by older daemons.
   */
  materializationRetries?: MaterializationRetrySummary;
}

/**
 * Delivery-state tallies for one monitor's projections into the lead session(s)
 * of a single workspace. The states are distinct (000 AP: _unread_,
 * _claimed_, and _acknowledged_ are not the same — claiming a delivery never
 * acknowledges it), so they are counted independently rather than collapsed.
 */
export interface DoctorDeliveryCounts {
  /**
   * Unsuppressed, unacknowledged projections without a current claim. This
   * includes previously surfaced monitor projections whose claim TTL has
   * expired: they return to unread and keep their first-surfaced history.
   */
  unread: number;
  /** Unsuppressed projections with a current claim awaiting acknowledgement. */
  claimed: number;
  /** Unsuppressed projections that have been acknowledged. */
  acknowledged: number;
  /** Net intermediates consumed without being surfaced; absent in older reports. */
  netSuppressed?: number;
}

/**
 * Observations of one monitor that the runtime dropped for good, and that are
 * still outstanding because nothing has superseded them (002 §2). One rule
 * covers every kind of drop: an observation the retry outbox could not retain
 * with its ordered suffix ("Admission outcomes when the outbox cannot retain a
 * suffix"), an observation a debounce or rollup hold refused because it
 * cannot be serialized (002 §4.7), and the observation of a terminal retry an
 * operator skipped (002 §2.7). A drop with an object key
 * is superseded only by a later event of the same monitor, workspace and
 * object key; a drop without one, only by a later span of that monitor in that
 * workspace that materializes an event and drops nothing. Quiet ticks, notify
 * holds, observe failures and restarts supersede nothing.
 *
 * Read from the durable `observation_history` rows that record those drops, so
 * it survives restarts and reads the same with or without a daemon. Every text
 * field is the bounded, control-normalized metadata stored on the newest drop
 * row; the observation's payload is never part of it.
 */
export interface UnretainedObservationLoss {
  /** How many drops of this monitor in this workspace are still outstanding, across every span and kind. */
  count: number;
  /** When the newest outstanding drop was recorded. */
  recordedAt: Date;
  /**
   * The newest drop's error: the materialization error followed by
   * `Not retained for retry: <reason>` for an outbox drop, the refusal
   * message for a hold refusal (002 §4.7), or the retry's last error followed
   * by `Retry skipped after <n> failed attempts[: <reason>].` for a skipped
   * terminal retry (002 §2.7).
   */
  error: string;
  /** The newest dropped observation's 1-based position in its span, when recorded (never for a hold refusal or a skipped retry). */
  position?: number;
  /** How many observations that span dispatched, when recorded (never for a hold refusal or a skipped retry). */
  spanSize?: number;
  /** The newest dropped observation's source `objectKey`, when it had one. */
  objectKey?: string;
  /** The newest dropped observation's source `title`, when it had one. */
  title?: string;
}

/**
 * A per-monitor health rollup produced by
 * {@link AgentMonitorRuntime.doctorReport}. Every field is derived from durable
 * state (persisted observation history, `monitor_events`, and session
 * projections), so it is accurate whether or not a daemon is currently running —
 * the daemon writes the same SQLite store the report reads (mirrors
 * `daemon status` and `monitor explain`'s in-process reads).
 */
export interface DoctorMonitorRollup {
  id: string;
  displayName: string;
  sourceName: string;
  urgency: Urgency;
  /** `false` when the monitor's `watch` config fails source/schema validation. */
  valid: boolean;
  /** The joined validation error(s); present only when `valid` is `false`. */
  validationError?: string;
  /** Unknown-key advisories (001 §3); they never make the monitor invalid. */
  warnings?: string[];
  /**
   * The error of the latest source call when it failed; absent otherwise and in
   * reports from older daemons.
   */
  observationError?: string;
  /**
   * The monitor definition's path, present only alongside `sourceHealth` or
   * `observationError` so a remediation can name it. Absent in reports from older daemons.
   */
  filePath?: string;
  /**
   * Timestamp of this monitor's latest observation run: the last completed
   * observation tick, or a later run that errored (or, when nothing has
   * completed, the newest observation-history row). `undefined` when the monitor has
   * never been observed.
   */
  lastObservedAt?: Date;
  /**
   * `true` when no observation run is recorded for this monitor, neither a
   * completed tick nor a history row (errored runs count) — the explicit
   * "never observed" marker (issue #267).
   */
  neverObserved: boolean;
  /** Whether the monitor is due to observe now. */
  due: boolean;
  /** The next time the monitor is due to observe; `undefined` when unknown. */
  nextDueAt?: Date;
  /**
   * A human-readable cadence descriptor, e.g. `every 30s` (interval sources) or
   * `cron '0 9 * * 1-5'` (schedule sources).
   */
  cadence: string;
  /**
   * Present only when the poll loop makes this monitor's effective cadence
   * longer than its interval: {@link DoctorReportInput.pollMs} is longer than
   * the interval, or does not divide it. `effectiveMs` is the interval rounded
   * up to a whole number of polls, and `nextDueAt` and `due` follow it.
   */
  pollLimit?: { intervalMs: number; pollMs: number; effectiveMs: number };
  /**
   * Timestamp of the most recent materialized event for this monitor in the
   * report's workspace; `undefined` when nothing has materialized.
   */
  lastEventAt?: Date;
  /** Delivery-state tallies across this workspace's lead-session projections. */
  delivery: DoctorDeliveryCounts;
  /**
   * Durable failed observations awaiting retry or operator repair. Duplicated
   * ids omit this summary: their one outbox belongs to the report's orphaned
   * groups instead of being attributed to each conflicting definition.
   * Optional for compatibility with reports returned by older daemons.
   */
  materializationRetries?: MaterializationRetrySummary;
  /**
   * Present while this monitor has an outstanding dropped observation (one the
   * retry outbox could not retain, or one a hold refused); absent once every
   * drop is superseded (see {@link UnretainedObservationLoss}), and in reports
   * from older daemons. Duplicated ids omit it: their loss belongs to the
   * report's orphaned groups, like their retained work.
   */
  unretainedObservationLoss?: UnretainedObservationLoss;
  /**
   * What the source says is wrong with its latest observation (003 §2.9), e.g. a
   * failing command; absent when healthy and in reports from older daemons.
   */
  sourceHealth?: SourceHealthProblem;
}

/** A parse-level failure attributed to a monitor id (or file path fallback). */
export interface DoctorParseError {
  /** The monitor id (folder/stem), or the file path when the id can't be derived. */
  id: string;
  error: string;
}

/** Input for {@link AgentMonitorRuntime.doctorReport}. */
export interface DoctorReportInput {
  /** Directory containing `MONITOR.md` definitions (e.g. `.claude/monitors`). */
  monitorsDir: string;
  /**
   * Workspace path for session projection and event scoping. Required: an
   * unscoped report would mix workspace-agnostic sessions with unscoped
   * events/projections and become internally inconsistent.
   */
  workspacePath: string;
  /** Clock override (tests). Defaults to `new Date()`. */
  now?: Date;
  /** Observation-history rows to inspect per monitor when detecting activity. Default `1`. */
  historyLimit?: number;
  /**
   * The observing daemon's poll interval in milliseconds, when one is running.
   * An interval monitor cannot be observed more often than this (002 §2.1).
   */
  pollMs?: number;
}

/**
 * The workspace-wide, durable-state health report behind the
 * `agentmonitors doctor` command (005 §"doctor", issue #267). It is a
 * read-only diagnosis of the core/daemon side; the CLI layers the
 * project-enabled and daemon-reachable checks (both CLI-only concerns) on
 * top of it.
 */
export interface MonitorDoctorReport {
  /**
   * Accepted notify batches, scoped to this workspace and independent of current
   * definition validity or existence. Each strategy's batch appears once.
   * Optional for compatibility with reports returned by older daemons.
   */
  heldNotifyWork?: HeldNotifyWork[];
  /** Terminal discards, including declarations no longer discovered as active. */
  heldNotifyDispositions?: HeldNotifyDisposition[];
  /** Malformed persisted notify rows in this workspace. */
  notifyStateErrors?: {
    monitorId: string;
    workspacePath: string;
    error: string;
  }[];
  /** Malformed tags on events visible to a workspace-level read. */
  eventTagErrors?: {
    eventId: string;
    monitorId: string;
    workspacePath: string | null;
    error: string;
  }[];
  generatedAt: Date;
  monitorsDir: string;
  /**
   * Always set: mirrors {@link DoctorReportInput.workspacePath}, which is
   * required (a report can never be workspace-unscoped). Callers can rely on
   * this to name the exact workspace a `lead-session` failure searched
   * (issue #335) rather than treating it as possibly absent.
   */
  workspacePath: string;
  /** Whether the monitors directory exists on disk. */
  monitorsDirExists: boolean;
  /** Every discovered monitor's rollup (both valid and invalid definitions). */
  monitors: DoctorMonitorRollup[];
  /**
   * Recovery obligations of ids with no usable definition (removed,
   * parse-failed or duplicated persistent definitions, and retired ephemeral
   * monitors): retained outboxes and outstanding unretained-observation
   * losses. These are not synthetic monitor definitions. Each id's obligations
   * appear in exactly one place: here, on its monitor rollup, or in
   * {@link MonitorDoctorReport.ephemeralMonitorWork}. Ordered by monitor id.
   * Optional for compatibility with older daemon reports.
   */
  orphanedMonitorWork?: OrphanedMonitorWork[];
  /**
   * Recovery obligations of live ephemeral monitors, attributed to them rather
   * than reported as orphaned. Ordered by monitor id. Optional for
   * compatibility with older daemon reports.
   */
  ephemeralMonitorWork?: EphemeralMonitorWork[];
  /** Count of discovered monitors that failed validation. */
  invalidCount: number;
  /** Monitor-id collisions across the tree (001 §4). */
  duplicateIds: DuplicateMonitorId[];
  /** Parse-level failures (a `MONITOR.md` that could not be parsed at all). */
  parseErrors: DoctorParseError[];
  /** Lead sessions registered for this workspace. */
  leadSessions: AgentSessionRecord[];
  /** `true` when at least one lead session exists for the workspace. */
  hasLeadSession: boolean;
}

export type SessionUnreadCounts = UrgencyCounts & { total: number };

export interface SessionHookState {
  updatedAt: string;
  sessionId: string;
  unread: SessionUnreadCounts;
  hasPendingHigh: boolean;
  hasPendingNormal: boolean;
  hasPendingLow: boolean;
  latestHighTitles: string[];
}

export interface MonitorRuntimeState {
  lastObservationAt?: Date;
  sourceState?: unknown;
  notifyState: NotifyRuntimeState;
}

/**
 * The first known release prerequisite in tick order, separate from pacing.
 * `none` means no current barrier was found, not a guarantee against concurrent
 * edits, source failures or storage failures during a later tick.
 * @public
 */
export type HeldNotifyBarrier =
  | 'none'
  | 'definition-rejected'
  | 'source-unavailable'
  | 'owner-inactive'
  | 'owner-suspended'
  | 'declaration-retired'
  | 'workspace-mismatch'
  | 'declaration-invalid'
  | 'retained-work'
  | 'capture-invalid';

/**
 * Accepted observations waiting for notify pacing, distinct from materialized
 * events and retry outboxes. Counts and timing come from the persisted batch;
 * definition repair permits release but does not bypass pacing or retry order.
 * @public
 */
export interface HeldNotifyWork {
  /** Monitor route within the report's workspace, even without a usable definition. */
  monitorId: string;
  /** The persisted batch's pacing strategy; throttle never retains observations. */
  strategy: 'debounce' | 'rollup';
  /** Accepted envelopes in this batch, not source observations in the latest tick. */
  observations: number;
  /** Whether a missing, ambiguous or rejected persistent definition (including an unresolved source) prevents this batch's release. */
  blockedByDefinition: boolean;
  /** First known release prerequisite; false definition blockage alone never implies eligibility. */
  releaseBarrier: HeldNotifyBarrier;
  /** Shared text/structured explanation of what permits release. */
  reason: string;
  /** Debounce settle deadline as stored, including elapsed deadlines awaiting a tick. */
  dueAt?: string;
  /** Whether the debounce deadline has elapsed at report generation. */
  overdue?: boolean;
  /** Rollup cron from the captured definition; `unknown` for unavailable legacy metadata. */
  window?: string;
  /** Captured rollup timezone, default UTC; `unknown` when legacy metadata is unavailable. */
  timezone?: string;
}

export interface PendingDebounceState {
  observations: StoredObservationEnvelope[];
  dueAt: string;
}

/**
 * Durable accumulation state for the scheduled-rollup Pace mode
 * (`notify.strategy: rollup`, 001 §3.6 / 002 §4.4). Every observation produced
 * since the last window flush is appended to `observations`; unlike
 * `PendingDebounceState` there is **no** `dueAt` reset on each new observation —
 * the flush time is schedule-driven (the author's `window` cron), not
 * settle-driven. The batch is persisted in `monitor_state.notify_state` and
 * **MUST** survive a daemon restart (002 §4.4 step 1, BP1); it is hydrated and
 * flushed on the first tick where the window cron fires with a non-empty batch.
 *
 * @see docs/specs/002-runtime-delivery.md §4.4
 */
export interface PendingRollupState {
  observations: StoredObservationEnvelope[];
}

/**
 * A terminal accounting of accepted notify observations removed at retirement.
 * Stored with the scoped notify state, independently of declaration discovery.
 * @public
 */
export interface HeldNotifyDisposition {
  /** The declaration whose accepted work was discarded. */
  monitorId: string;
  /** Cancel is distinct from explicit session end or inactivity retirement. */
  disposition: 'discarded-on-cancel' | 'discarded-on-retirement';
  /** ISO timestamp of the retirement decision. */
  recordedAt: string;
  /** Accepted observations removed from debounce and rollup holds combined. */
  observations: number;
}

export interface NotifyRuntimeState {
  /** Terminal receipt replaces held envelopes in the retirement transaction. */
  disposition?: HeldNotifyDisposition;
  suppressedUntil?: string;
  pendingDebounce?: PendingDebounceState;
  pendingRollup?: PendingRollupState;
  /**
   * The epoch-minute (Math.floor(ms / 60_000)) of the most recent rollup window
   * flush. Guards against duplicate flushes within the same calendar minute when
   * the tick interval is shorter than 60 s (002 §4.4 step 2 "at most once per
   * minute"). Persisted independently of `pendingRollup` so the guard survives
   * the flush that deletes `pendingRollup`.
   */
  rollupLastFiredMinute?: number;
}

export interface StoredObservationEnvelope {
  /** Milliseconds at source return, preserved across holds and retries. */
  acquiredAtMs?: number | undefined;
  monitor: MonitorDefinition;
  observation: Observation;
  observedAt: Date;
  /**
   * The urgency the runtime resolved for this observation —
   * `clamp(observation.salience ?? band.lo, band.lo, band.hi)` over the
   * monitor's authored `urgency` band. Drives both notify timing (the
   * high-urgency debounce default) and the materialized `monitor_events.urgency`
   * row, so a held batch and its event rows agree on the effective urgency.
   *
   * @see docs/specs/002-runtime-delivery.md §4.1, §5.1
   */
  effectiveUrgency: Urgency;
}

/**
 * One validated external event and the local workspace it belongs to, as the
 * receipt operation accepts it. The workspace identity is the canonical
 * daemon-owned identity that scopes the receipt key; it is never returned.
 * @public
 */
export interface ExternalEventReceiptInput {
  /** Nonempty, well-formed Unicode workspace identity; matched exactly. */
  workspaceIdentity: string;
  /** The external event, validated again by the operation before any write. */
  envelope: ExternalEventEnvelope;
}

/**
 * Durable state of an external-event receipt.
 *
 * - `materialized`: normal Agent Monitors events were committed.
 * - `held`: a supported notify delay captured the event durably.
 * - `suppressed`: local shaping policy deliberately produced no event.
 * - `stale`: a newer or equal object sequence had already been accepted, so
 *   no work ran.
 * - `failed`: deferred materialization exhausted its automatic retries. Only a
 *   later retry transition records it; acceptance never does.
 * @public
 */
export type ExternalEventReceiptOutcome =
  | 'materialized'
  | 'held'
  | 'suppressed'
  | 'stale'
  | 'failed';

/**
 * Safe receipt metadata; deliberately excludes workspace identity, semantic
 * hash, scope, state, payload, and resume cursor.
 * @public
 */
export interface ExternalEventReceiptRecord {
  /** Stable Agent Monitors receipt identifier. */
  receiptId: string;
  /** Local monitor identity from the validated envelope. */
  monitorId: string;
  /** Stable external producer name. */
  source: string;
  /** Producer-assigned idempotency identifier. */
  upstreamEventId: string;
  /** Producer object whose current state was observed. */
  objectId: string;
  /** Producer sequence accepted for the object. */
  objectSequence: number;
  /** Source-defined semantic event label. */
  eventKind: string;
  /** Agent Monitors change classification. */
  changeKind: ExternalEventEnvelope['changeKind'];
  /** Original RFC 3339 producer timestamp. */
  occurredAt: string;
  /** Current durable receipt outcome. */
  outcome: ExternalEventReceiptOutcome;
  /** Correlated Agent Monitors event IDs, empty before materialization. */
  eventIds: string[];
  /** Deferred materialization failures recorded so far. */
  attemptCount: number;
  /** Safe bounded failure detail, or `null`. */
  lastError: string | null;
  /** Next deferred attempt, or `null` when none is scheduled. */
  nextAttemptAt: Date | null;
  /** Local durable acceptance time. */
  acceptedAt: Date;
  /** Local materialization time, or `null` before materialization. */
  materializedAt: Date | null;
  /** Time of the latest durable receipt transition. */
  updatedAt: Date;
}

/** Highest accepted sequence for one exact external object route. @public */
export interface ExternalObjectSequenceRecord {
  /** Canonical local workspace identity. */
  workspaceIdentity: string;
  /** Local monitor identity from the accepted envelope. */
  monitorId: string;
  /** Stable external producer name. */
  source: string;
  /** Producer object whose sequence is tracked. */
  objectId: string;
  /** Highest sequence accepted for the exact route. */
  highestSequence: number;
  /** Receipt that most recently advanced the sequence. */
  receiptId: string;
  /** Producer idempotency identifier that advanced the sequence. */
  upstreamEventId: string;
  /** Time the sequence was last advanced. */
  updatedAt: Date;
}

/** Context passed to new-event durable work inside the receipt transaction. @public */
export interface ExternalEventReceiptContext {
  /** Receipt identifier reserved for the accepted event. */
  receiptId: string;
  /** Stable local acceptance time for every write in the transaction. */
  acceptedAt: Date;
}

/**
 * Durable consequence produced inside a new receipt's acceptance transaction.
 * Materialized work requires at least one event ID; `held` and `suppressed`
 * cannot carry event correlation or a materialization timestamp. `failed` and
 * `stale` are not initial outcomes: the operation records `stale` itself, and
 * only an exhausted deferred retry records `failed`.
 * @public
 */
export type ExternalEventReceiptCompletion =
  | {
      /** The callback durably materialized normal Agent Monitors events. */
      outcome: 'materialized';
      /** Unique, nonempty event IDs in well-formed Unicode committed by the callback. */
      eventIds: [string, ...string[]];
      /** Materialization time; defaults to the receipt acceptance time. */
      materializedAt?: Date;
      /** Writer completions are plain synchronous data. */
      then?: never;
    }
  | {
      /** A supported delay held the work, or local policy suppressed it. */
      outcome: 'held' | 'suppressed';
      /** Non-materialized outcomes cannot claim event correlation. */
      eventIds?: never;
      /** Non-materialized outcomes cannot claim a materialization time. */
      materializedAt?: never;
      /** Writer completions are plain synchronous data. */
      then?: never;
    };

/**
 * Synchronous durable work for a genuinely new, non-stale receipt.
 *
 * Boundary rules:
 *
 * - It runs inside the same immediate transaction as the receipt and the object's
 *   high-water sequence, after that sequence is reserved. Duplicate, conflict,
 *   and stale decisions skip the callback.
 * - It MUST be synchronous and write through the same database connection.
 *   An async function is refused before invocation. A returned promise or
 *   thenable rolls back the transaction. The guard refuses later calls through
 *   the receipt's connection in the callback's own async context. A pre-existing
 *   async scope runs outside that guard. The caller must keep all durable work synchronous
 *   on the receipt's connection and ensure work handed to a pre-existing scope makes no
 *   deferred writes. The caller must propagate a database error that aborts its transaction.
 * - Throwing rolls back the callback's writes together with the receipt and
 *   sequence.
 * - It may accept other external events re-entrantly. A nested call runs in the
 *   outer transaction and commits or rolls back with it. Because the outer
 *   sequence is reserved first, a nested event for the same object at or below
 *   it is `stale`, and a higher one advances the high-water mark, which the outer
 *   call never lowers afterwards. A nested call for the exact identity being
 *   accepted (workspace, monitor, source, upstream event) is refused with an
 *   error.
 * @public
 */
export type ExternalEventReceiptOperation = (
  context: ExternalEventReceiptContext,
) => ExternalEventReceiptCompletion;

/** Idempotency and ordering decision returned by receipt persistence. @public */
export type ExternalEventReceiptDecision =
  | {
      /** A new receipt and its durable consequence committed. */
      decision: 'accepted';
      /** Newly committed safe receipt status. */
      receipt: ExternalEventReceiptRecord;
    }
  | {
      /** The same key and semantic hash were already committed. */
      decision: 'duplicate';
      /** Existing safe receipt status; the operation was not invoked. */
      receipt: ExternalEventReceiptRecord;
    }
  | {
      /** The same idempotency key was reused with different semantic content. */
      decision: 'conflict';
      /** Existing receipt that owns the conflicting key. */
      existingReceiptId: string;
    };

/** Maximum durable retry rows per workspace and monitor. @public */
export const MATERIALIZATION_RETRY_MAX_RECORDS = 256;
/** Maximum serialized envelope bytes per workspace and monitor. @public */
export const MATERIALIZATION_RETRY_MAX_BYTES = 8 * 1024 * 1024;
/** Delay before each automatic materialization retry. @public */
export const MATERIALIZATION_RETRY_DELAYS_MS = [
  1_000, 5_000, 30_000, 120_000, 300_000,
] as const;
/** Attempts after which a retry becomes terminal and requires re-arm. @public */
export const MATERIALIZATION_RETRY_MAX_ATTEMPTS = 5;
/**
 * Longest operator reason a skipped retry records, in characters after
 * trimming. A skip with a longer reason is refused, so the recorded loss
 * always keeps the retry's last error and the skip note in full alongside it.
 * @public
 */
export const MATERIALIZATION_RETRY_SKIP_REASON_MAX_LENGTH = 200;

/** Durable lifecycle state for one failed materialization. @public */
export type MaterializationRetryStatus = 'pending' | 'terminal';

/** A durable failed observation retained until materialization succeeds. @public */
export interface MaterializationRetryRecord {
  /** Stable retry id used by the operator re-arm flow. */
  id: string;
  /** Canonical workspace route, or null for a global monitor. */
  workspacePath: string | null;
  /** Trusted monitor route captured at enqueue time. */
  monitorId: string;
  /** Trusted observation-source route captured at enqueue time. */
  sourceName: string;
  /**
   * Restored supported plain-data observation. Detectable unsupported nested
   * data is rejected at enqueue; `observedAt` is restored as a Date.
   */
  envelope: StoredObservationEnvelope;
  /** UTF-8 bytes the retained observation occupies in storage. */
  envelopeBytes: number;
  /** Number of failed automatic attempts since enqueue or re-arm. */
  attemptCount: number;
  /** Whether automatic work remains eligible or requires operator re-arm. */
  status: MaterializationRetryStatus;
  /** Next eligible attempt; null while terminal or behind an older retry. */
  nextAttemptAt: Date | null;
  /** Control-stripped, 1,024-character failure summary. */
  lastError: string | null;
  /** Time the failed observation first entered the outbox. */
  createdAt: Date;
  /** Time of the most recent failed attempt or operator re-arm. */
  updatedAt: Date;
}

/** Input to atomically enqueue one failed materialization. @public */
export interface EnqueueMaterializationRetryInput {
  /** Canonical workspace route, or null for a global monitor. */
  workspacePath: string | null;
  /** Trusted monitor route; must match `envelope.monitor.id`. */
  monitorId: string;
  /** Trusted source route; must match the envelope's watch type. */
  sourceName: string;
  /**
   * Failed observation to persist losslessly for a later attempt. Callers must
   * supply ordinary data records and dense arrays of JSON primitives (excluding
   * negative zero). Built-in/class instances, even with replaced prototypes, are
   * outside this domain. `observedAt` is the sole Date leaf and must be valid,
   * have Date.prototype, and have no own properties.
   * Detectable violations (including proxies, accessors, cycles and intrinsic
   * brands exposed by Node) raise a serialization domain error. Validation is
   * not authentication of object provenance or unobservable private state;
   * callers remain responsible for the plain-data precondition.
   */
  envelope: StoredObservationEnvelope;
  /** Failure text to sanitize and persist as bounded operator diagnostics. */
  error: string;
}

/** Oldest-first retry query. `dueAt` always excludes terminal records. @public */
export interface MaterializationRetryQuery {
  /** Exact workspace route; omit to query every workspace. */
  workspacePath?: string | null;
  /** Exact monitor id; omit to query every monitor. */
  monitorId?: string;
  /** Exact lifecycle state; omit to include both states. */
  status?: MaterializationRetryStatus;
  /** Include only each monitor's oldest record, if pending and due by this time. */
  dueAt?: Date;
  /** Maximum oldest-first rows; defaults to the per-monitor capacity. */
  limit?: number;
}

/**
 * What kind of monitor an id with recovery obligations belongs to: a
 * `persistent` monitor is authored as a `MONITOR.md` definition; an
 * `ephemeral` monitor was declared by an agent session (`ephemeral:` id) and
 * never had a definition file.
 * @public
 */
export type DoctorMonitorKind = 'persistent' | 'ephemeral';

/**
 * Recovery obligations of a monitor id that has no usable definition in the
 * doctor's workspace: a persistent monitor whose `MONITOR.md` was removed, no
 * longer parses, or is duplicated, or an ephemeral monitor that was cancelled
 * or reaped. It holds the id's retained retry work and its outstanding
 * unretained-observation loss; each field is present only when there is
 * something to report, and at least one always is. The containing doctor
 * report supplies its workspace; captured source/configuration metadata is
 * deliberately not reconstructed.
 * @public
 */
export interface OrphanedMonitorWork {
  /** Durable route identity needed to inspect the obligations. */
  monitorId: string;
  /**
   * `persistent` for a directory-defined id, `ephemeral` for a retired
   * ephemeral monitor (a live one is reported in
   * {@link MonitorDoctorReport.ephemeralMonitorWork} instead).
   */
  monitorKind: DoctorMonitorKind;
  /** Retained retry work, present only while the outbox holds records; never envelopes. */
  materializationRetries?: MaterializationRetrySummary;
  /**
   * Present while the id has an outstanding dropped observation (one the
   * retry outbox could not retain, or one a hold refused).
   */
  unretainedObservationLoss?: UnretainedObservationLoss;
}

/**
 * Recovery obligations of a live (`active`) ephemeral monitor whose rows are
 * in the doctor's workspace. Ephemeral monitors have no `MONITOR.md`, so they
 * have no rollup in {@link MonitorDoctorReport.monitors}; their obligations
 * are attributed to them here rather than reported as orphaned. Each field is
 * present only when there is something to report, and at least one always is.
 * @public
 */
export interface EphemeralMonitorWork {
  /** The ephemeral monitor's `ephemeral:<sessionId>/<ulid>` id. */
  monitorId: string;
  /** The AgentMon session that declared it and can cancel it. */
  sessionId: string;
  /** Retained retry work, present only while the outbox holds records; never envelopes. */
  materializationRetries?: MaterializationRetrySummary;
  /** Present while the monitor has an outstanding dropped observation. */
  unretainedObservationLoss?: UnretainedObservationLoss;
  /**
   * Present only while the monitor's persisted scope fails the source's scope
   * preflight, the same check every tick applies. The tick then skips the
   * watch, and an ephemeral scope cannot be edited, so the work above can
   * never be superseded. Cancelling the watch and declaring it again with a
   * valid scope restores observation, but the new declaration gets a new id,
   * so this id's outstanding drop and retained work stay reported under its
   * retired id. Absent when the scope is accepted.
   */
  validationError?: string;
}

/** Operator-safe retry metadata that never contains an envelope or payload. @public */
export interface MaterializationRetryDiagnostic {
  /** Stable retry id used by the operator re-arm flow. */
  id: string;
  /** Whether automatic work remains eligible or requires operator re-arm. */
  status: MaterializationRetryStatus;
  /** Number of failed automatic attempts since enqueue or re-arm. */
  attemptCount: number;
  /** Next eligible attempt; null while terminal or behind an older retry. */
  nextAttemptAt: Date | null;
  /** Control-stripped, 1,024-character failure summary. */
  lastError: string | null;
  /** Time the failed observation first entered the outbox. */
  createdAt: Date;
  /** Time of the most recent failed attempt or operator re-arm. */
  updatedAt: Date;
}

/**
 * Names one retained retry for an operator repair
 * ({@link AgentMonitorRuntime.rearmMaterializationRetry},
 * {@link AgentMonitorRuntime.skipMaterializationRetry}): the record id that
 * retry diagnostics list, and the workspace/monitor route it belongs to. A
 * retry of another monitor or workspace is treated as not found, so a
 * mistyped route never repairs someone else's work. @public
 */
export interface MaterializationRetryRepairInput {
  /** The monitor whose outbox holds the retry. */
  monitorId: string;
  /** The retry's record id, as `monitor explain` and `doctor` list it. */
  retryId: string;
  /** The exact workspace the retry was admitted in. */
  workspacePath: string;
}

/** A skip names its retry like a re-arm and may say why it is given up. @public */
export interface MaterializationRetrySkipInput extends MaterializationRetryRepairInput {
  /**
   * Optional operator note, recorded with the loss after the retry's last
   * error. Stored as a single-line diagnostic; at most
   * {@link MATERIALIZATION_RETRY_SKIP_REASON_MAX_LENGTH} characters after
   * trimming, or the skip is refused.
   */
  reason?: string;
}

/**
 * What an operator repair did to a terminal retry (002 §2.7, §2.8):
 *
 * - `rearmed`: the retry is back on automatic retry, its attempts reset;
 * - `skipped`: the retry is removed and its observation is recorded as an
 *   outstanding loss (002 §2);
 * - `verify-artifact-cleanup`: the retry is removed and nothing is recorded,
 *   because its observation is a verify artifact whose cleanup authority is in
 *   effect (002 §2.8). Dropping it is the cleanup its owner asked for, not lost
 *   work, so either repair removes it this way instead of re-arming it or
 *   recording a loss.
 *
 * @public
 */
export type MaterializationRetryRepairOutcome =
  | 'rearmed'
  | 'skipped'
  | 'verify-artifact-cleanup';

/**
 * The result of an operator repair of a terminal retry
 * ({@link AgentMonitorRuntime.rearmMaterializationRetry},
 * {@link AgentMonitorRuntime.skipMaterializationRetry}). @public
 */
export interface MaterializationRetryRepairResult {
  /** What the repair did; see {@link MaterializationRetryRepairOutcome}. */
  outcome: MaterializationRetryRepairOutcome;
  /**
   * The retry's safe metadata: as it is after a re-arm, or as it was when it
   * was removed.
   */
  retry: MaterializationRetryDiagnostic;
}

/** Aggregate and bounded record-level diagnostics for one retry outbox. @public */
export interface MaterializationRetrySummary {
  /** Records still eligible for automatic retry. */
  pending: number;
  /** Records paused until explicit operator re-arm. */
  terminal: number;
  /** Total UTF-8 bytes occupied by stored envelopes in both states. */
  bytes: number;
  /** Oldest-first safe metadata, without stored envelopes or payloads. */
  records: MaterializationRetryDiagnostic[];
}

export interface ProcessObservationInput {
  /** Original acquisition instant, when the observation came from a poll. */
  acquiredAtMs?: number | undefined;
  monitor: MonitorDefinition;
  sourceName: string;
  observation: Observation;
  observedAt: Date;
  workspacePath?: string;
  /**
   * The effective urgency resolved at notify time
   * (`clamp(salience ?? band.lo, band.lo, band.hi)`). The materialized
   * `monitor_events.urgency` row MUST use this value so the persisted event and
   * the notify-timing decision agree (002 §5.1).
   */
  effectiveUrgency: Urgency;
  /**
   * Present only for an ephemeral monitor (007 §4): the declaring session id.
   * When set, the materialized event projects into ONLY this session, never a
   * sibling lead session in the same workspace (007 §4.6 isolation).
   */
  restrictToSessionId?: string;
}

export interface PollingDecision {
  due: boolean;
  nextPollMs?: number;
  nextDueAt?: Date;
}

/**
 * A monitor whose observation failed on a tick, surfaced so callers can
 * distinguish a genuine no-change from a broken source without re-querying
 * `observation_history`.
 */
export interface ErroredObservation {
  monitorId: string;
  message: string;
}

/**
 * A monitor paused before observation: either its cadence is not due, or it
 * cannot run as written (its file does not parse or fails the schema, it names
 * an unknown source, or its source config is invalid). Validation skips have no due time: correcting the
 * config, rather than waiting, allows observation to resume with retained state.
 *
 * @see docs/specs/002-runtime-delivery.md §2.5
 */
export type SkippedMonitor =
  | {
      monitorId: string;
      /** The earliest time at which this valid monitor is due again. */
      nextDueAt: Date;
      validationError?: never;
      waitingForCron?: never;
    }
  | {
      monitorId: string;
      /** The monitor next runs on a matching cron minute. */
      waitingForCron: true;
      validationError?: never;
      nextDueAt?: never;
    }
  | {
      monitorId: string;
      /** Why the monitor cannot run: parse, schema, unknown-source or source-config diagnostics. */
      validationError: string;
      nextDueAt?: never;
      waitingForCron?: never;
    };

/**
 * Options for a single `AgentMonitorRuntime.tick()` call.
 */
export interface RuntimeTickOptions {
  /**
   * Evaluate every monitor as if it were due and release held debounce
   * batches on this tick (002 §2.1, §4.1; issue #801). Intended for one-shot
   * testing (`daemon once --force`): a monitor inside its interval or before
   * its cron window is observed anyway, and a debounce batch that would
   * otherwise settle until its `dueAt` is materialized now. The acquisition
   * is still recorded, so the next unforced tick waits a full interval (for
   * cron cadence, the current minute counts as consumed). Rollup windows,
   * throttle suppression and a source dispatch in flight in another process
   * (that monitor is skipped and its held batch keeps its deadline) are
   * unchanged. Defaults to `false`.
   */
  force?: boolean;
}

/**
 * Summary returned by a single `AgentMonitorRuntime.tick()` call.
 *
 * Note: errored monitors (whose `observe()` threw, or whose `ingest()` failed)
 * are still included in `evaluatedMonitors` — they were attempted even though
 * their outcome is `errored` rather than `triggered`/`suppressed`/`no-change`.
 * They are additionally listed in `erroredObservations`, populated from the
 * same path that writes an `errored` row to `observation_history`, so the tick
 * itself can report the failure rather than silently print `emitted 0`.
 *
 * Monitors that cannot run as written, or whose cadence is not yet due, are
 * listed in `skippedMonitors`, distinguishing a config requiring correction
 * from a valid monitor waiting to run and from an empty monitor directory.
 */
export interface RuntimeTickResult {
  evaluatedMonitors: string[];
  emittedEventIds: string[];
  erroredObservations: ErroredObservation[];
  skippedMonitors: SkippedMonitor[];
}

/**
 * A live handle over the continuous watchers started by
 * `AgentMonitorRuntime.watchMonitors()`. While a monitor is being watched, the
 * tick loop skips its one-shot `observe()` so it is not driven twice.
 */
export interface WatchHandle {
  /** The ids of the monitors with an active watcher under this handle. */
  readonly monitorIds: string[];
  /** Abort every watcher this handle started and wait for them to settle. */
  stop(): Promise<void>;
}

/**
 * One notify dispatch decision over a batch of observations.
 *
 * `emitted` proceeds to materialization now; `nextState` is the notify state to
 * persist, including any debounce/rollup hold. `notHeld` lists observations a
 * hold refused because their envelope cannot be serialized into
 * `monitor_state.notify_state` (002 §4.7): they are neither emitted nor held,
 * and the caller records each as outstanding loss and reports it.
 *
 * @internal
 */
export interface NotifyDispatchResult {
  emitted: StoredObservationEnvelope[];
  nextState: NotifyRuntimeState;
  notHeld: NotHeldObservation[];
  /** Observations this dispatch discarded inside a throttle cooldown. */
  throttleDiscarded?: number;
}

/**
 * An observation a debounce or rollup hold refused at acceptance because its
 * envelope cannot be serialized (002 §4.7). `message` is the complete,
 * single-line outcome text: it names the observation, the hold strategy and
 * the serializer's reason.
 *
 * A refusal is loss (002 §2): admission records it with the same drop identity
 * as an observation the retry outbox could not retain, at its place in the
 * span's dispatched order.
 *
 * @internal
 */
export interface NotHeldObservation {
  observation: Observation;
  message: string;
  /**
   * The index in the same dispatch's `emitted` list at which this refusal is
   * recorded: every envelope before it is of an observation older than the
   * refusal, and every envelope from it on is of a newer one. Admission
   * records the loss after the first `emittedBefore` envelopes and before the
   * rest, so only an event of a newer observation of the same key supersedes
   * it.
   *
   * The envelopes before it are held work flushed when its settle window had
   * already elapsed, siblings that arrived before it and went straight to
   * materialization, and, when an escalation later in the dispatch flushes the
   * debounce batch (002 §4.1), the observations that batch held at the moment
   * of refusal. A flushed batch keeps arrival order, so those held envelopes
   * are the first ones of the flush, and observations held after the refusal
   * follow them. A rollup refusal is always 0: rollup refuses only when its
   * window does not fire, and then it emits nothing.
   *
   * The count is over the dispatched list. When admission drops retired
   * verify artifacts from that list (002 §2.8), it re-counts the position over
   * the envelopes it keeps.
   */
  emittedBefore: number;
}

export interface RuntimeStatus {
  sessions: number;
  activeSessions: number;
  suspendedSessions: number;
  dormantSessions: number;
  events: number;
}

/**
 * The outcome of evaluating a due monitor on a tick:
 * - `triggered`: ≥1 observation became an event (including a tick that flushes a
 *   previously-held debounce batch even when no new observations were returned).
 * - `suppressed`: observations were returned but none emitted this tick —
 *   throttled or held in a debounce batch.
 * - `no-change`: the source returned no observations.
 * - `no-files-matched`: the source returned no observations because its
 *   file-system scope matched zero files; distinct from a quiet matched set.
 * - `errored`: a failure occurred and was isolated so the tick (or watcher)
 *   continued. Two cases produce this outcome:
 *   (1) The monitor's `observe()` threw or rejected in the tick loop. In this
 *       case `ingest()` was never called, so the monitor's persisted
 *       `sourceState` is left exactly as it was — no subsequent delta is
 *       dropped.
 *   (2) A dispatched observation failed deterministic materialization inside
 *       `ingest()` (tick or watch path). Earlier committed siblings remain
 *       events; the failed envelope and every later sibling are durably queued
 *       before the batch source checkpoint and notify state advance.
 *       `emittedEventIds` therefore names only committed events.
 *   In both cases the audit write itself is best-effort: a `recordObservationHistory`
 *   failure is swallowed so a failing audit row can never re-abort the tick.
 * - `rebaselined`: the source advanced its baseline without computing a delta
 *   (a graceful re-baseline after it could not diff against the prior point,
 *   e.g. a force-pushed/gc'd ref); distinct from `no-change` (genuinely nothing
 *   changed) and from `errored` (the source threw).
 */
export type ObservationOutcome =
  | 'triggered'
  | 'suppressed'
  | 'no-change'
  | 'no-files-matched'
  | 'errored'
  | 'rebaselined';

export interface ObservationHistoryRecord {
  id: string;
  monitorId: string;
  /** Observing daemon's workspace; `null` for global/legacy rows (issue #345). */
  workspacePath: string | null;
  sourceName: string;
  observationData: Record<string, unknown>;
  result: ObservationOutcome;
  createdAt: Date;
}

export interface ObservationHistoryQuery {
  monitorId?: string;
  /**
   * Scope to one workspace (issue #345 / #307). When set, only rows written by a
   * tick for this exact workspace are returned; omit to list across workspaces.
   */
  workspacePath?: string;
  limit?: number;
}

/**
 * Resolve the effective notify config for an observation: an authored
 * `notify` block always wins; otherwise `high`-urgency gets a default
 * debounce settle (`schedulingDefaults.highUrgencyDefaultDebounceSettleMs`)
 * so it isn't materialized instantly, and `normal`/`low` get none. This is
 * the single source of truth the runtime tick uses (`service.ts`) — anything
 * that needs to *reason about* notify timing (e.g. the CLI `verify` budget)
 * should call this rather than re-deriving the default.
 */
export function defaultNotifyConfigForUrgency(
  urgency: Urgency,
  notify?: NotifyConfig,
): NotifyConfig | undefined {
  if (notify) return notify;
  if (urgency === 'high') {
    return {
      strategy: 'debounce',
      'settle-for': `${String(schedulingDefaults.highUrgencyDefaultDebounceSettleMs / 1000)}s`,
    };
  }
  return undefined;
}

/**
 * Why cleanup authority took effect for a registered verify artifact (002
 * §2.8): the owner asked for cleanup after its proof, or the owner session was
 * no longer active (closed, reaped as stale, or missing) when the runtime
 * reconciled it.
 *
 * @public
 */
export type VerifyArtifactCleanupCause = 'owner-request' | 'owner-inactive';

/**
 * Durable, exact ownership of one synthetic artifact a `verify` run created
 * against a persistent workspace daemon (issue #562, 002 §2.8). The record
 * names one object key in one monitor and workspace. It is retained without
 * expiry: once cleanup has taken effect the runtime keeps that exact key out of
 * every later session, and the retained key cannot be registered again.
 *
 * @public
 */
export interface VerifyArtifactRecord {
  /** The verify run's random token; one record per run. */
  runId: string;
  /** The verify run's throwaway lead session. */
  ownerSessionId: string;
  /** The workspace whose daemon owns the artifact; ownership never crosses workspaces. */
  workspacePath: string;
  /** The monitor the run verified; the filter is scoped to it. */
  monitorId: string;
  /** The exact scratch path, which carries {@link VerifyArtifactRecord.runId}. */
  objectKey: string;
  /** When the run registered ownership, before creating the artifact. */
  registeredAt: Date;
  /** When cleanup authority was first recorded; never cleared once set. */
  cleanupRequestedAt: Date | null;
  /** Why cleanup authority took effect; `null` while the run is still in its proof phase. */
  cleanupCause: VerifyArtifactCleanupCause | null;
}

/**
 * Register exact ownership of a verify scratch artifact before creating it
 * (002 §2.8). `objectKey` must be a verify scratch path whose token equals
 * `runId`; real watched paths are refused.
 *
 * @public
 */
export interface RegisterVerifyArtifactInput {
  /** The run's random 12-hex-digit token, embedded in `objectKey`. */
  runId: string;
  /** The run's own active lead session in `workspacePath`. */
  ownerSessionId: string;
  /** The workspace whose daemon owns the artifact. */
  workspacePath: string;
  /** The monitor being verified; filtering is scoped to it. */
  monitorId: string;
  /** The exact scratch path the run is about to create. */
  objectKey: string;
  /** Registration time; defaults to the current clock. */
  now?: Date;
}

/** The outcome of a verify artifact cleanup request (002 §2.8). @public */
export interface VerifyArtifactCleanupResult {
  /** The record after the request; unchanged when cleanup was already recorded. */
  artifact: VerifyArtifactRecord;
  /** Events for the exact key that this request retracted. */
  retractedEventCount: number;
}
