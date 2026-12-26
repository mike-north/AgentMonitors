/**
 * Coordinate host-neutral observation, pacing, durable admission and session delivery.
 * Deterministic persistence completes before optional interpretation; source plugins
 * own acquisition while adapters own host-specific interaction. Source config must
 * pass the authoring contract before execution; rejected config pauses work without
 * consuming its durable baseline.
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import Database from 'better-sqlite3';
import { ulid } from 'ulid';
import { _monitorCommandLine } from '../commands/shell-arguments.js';
import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  replacePrivateFile,
  restrictExistingPathMode,
  writePrivateFileAtomic,
} from '../security/local-permissions.js';
import { scanMonitors, type ScanResult } from '../parser/scan-monitors.js';
import {
  sourceAdmissionFor,
  type AdmissionIdentity,
  type AdmissionScope,
  type PrecedingWork,
} from './source-admission.js';
import {
  parseMonitorFile,
  monitorIdFromPath,
  type ParseOutcome,
} from '../parser/parse-monitor.js';
import type { MonitorDefinition, Urgency } from '../schema/types.js';
import {
  monitorFrontmatterSchema,
  storedFrontmatterSchema,
} from '../schema/monitor-schema.js';
import {
  sourceDeclaresInterval,
  validateWatchScope,
} from '../schema/validate-scope.js';
import { parseDuration } from '../notify/notifier.js';
import type {
  Observation,
  ObservationSource,
  ObservationResult,
  SourceHealthProblem,
} from '../observation/types.js';
import type { SourceRegistry } from '../observation/registry.js';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { VERIFIED_CLAUDE_HOST_SURFACES } from '../adapter/claude-host-process.js';
import {
  readHostAncestryEntry,
  type HostAncestryReader,
} from '../process/host-process.js';
import { readProcessStartIdentity } from '../process/process-table.js';
import type { AgentRuntimeAdapter } from '../adapter/types.js';
import type { InterpretAdapter } from '../adapter/interpret.js';
import { buildDiff, changeDetectionStrategyOf } from './diff.js';
import {
  diagnoseReminderSuppression,
  type ReminderSessionCounts,
  type ReminderUrgency,
} from './reminder-diagnosis.js';
import { shapeObservation } from './shape-stage.js';
import {
  classifyCoalescingWithheldHold,
  classifyReminderHold,
  classifySettleWindowHold,
  type HookDeliveryDiagnosis,
  type HookDeliveryHold,
} from './hook-delivery-diagnosis.js';
import {
  MaterializationRetryNotFoundError,
  MaterializationRetryTransitionError,
  RetiredVerifyArtifactRetryError,
  RuntimeStore,
  computeNetCollapseView,
  netCollapseGroupKey,
} from './store.js';
import {
  workspaceEventDiagnostics,
  workspaceNotifyStates,
  monitorStateRoutes,
  withStoreWriter,
  learnNotifyPolicyIdentity,
  commitNotifyPolicyEdit,
  latestEventSequence,
  latestObjectEventMs,
  deleteMonitorAcquisition,
  monitorAcquisition,
  writeMonitorAcquisition,
  storeWriter,
} from './store-writer.js';
import {
  hasNotifyHold,
  InvalidNotifyStateError,
} from './notify-state-reader.js';
import {
  notifyPolicyKey,
  storedNotifyPolicyMatches,
  validateCapturedNotifyEnvelope,
  capturedNotifyRoute,
  type PolicyNotifyState,
} from './notify-policy.js';
import { DeliveryReservationRegistry } from './delivery-reservations.js';
import {
  describeHeldNotifyWork,
  heldNotifyStage,
} from './held-notify-diagnosis.js';
import { serializeRetryEnvelope } from './retry-envelope.js';
import {
  classifyHistory,
  retryDrainReport,
  type ClassifiedHistoryRow,
  type HistoryRowKind,
} from './explain-history.js';
import {
  isVerifyScratchObjectKey,
  verifyScratchRunId,
} from './verify-scratch-key.js';
import {
  SAFE_DIAGNOSTIC_TEXT_MAX,
  safeDiagnosticText,
} from './diagnostic-text.js';
import {
  rethrowIfRuntimeTransactionAborted,
  runRuntimeTransaction,
} from './runtime-transaction.js';
import type {
  AgentSessionRecord,
  HeldNotifyBarrier,
  HeldNotifyDisposition,
  HeldNotifyWork,
  DeclareEphemeralMonitorInput,
  DeliveryClaim,
  DeliveryEventSummary,
  DeliveryNewerEvent,
  DeliveryReservation,
  EphemeralMonitorRecord,
  DoctorDeliveryCounts,
  DoctorMonitorRollup,
  DoctorParseError,
  DoctorReportInput,
  EventQuery,
  MaterializationRetryDiagnostic,
  MaterializationRetryRecord,
  MaterializationRetryRepairInput,
  MaterializationRetryRepairResult,
  MaterializationRetrySkipInput,
  MaterializationRetrySummary,
  MonitorDoctorReport,
  MonitorDeliveryProjection,
  MonitorEventRecord,
  MonitorExplainInput,
  MonitorExplainReport,
  MonitorExplainStage,
  ErroredObservation,
  MonitorExplainStageId,
  MonitorExplainStageStatus,
  ObservationHistoryQuery,
  EphemeralMonitorWork,
  OrphanedMonitorWork,
  ObservationHistoryRecord,
  OpenSessionInput,
  PostMessageInput,
  PollingDecision,
  ProcessObservationInput,
  UnretainedObservationLoss,
  RuntimeTickOptions,
  RuntimeTickResult,
  StoredObservationEnvelope,
  RegisterVerifyArtifactInput,
  VerifyArtifactCleanupCause,
  VerifyArtifactCleanupResult,
  VerifyArtifactRecord,
  WatchHandle,
} from './types.js';
import {
  defaultNotifyConfigForUrgency,
  EPHEMERAL_MONITOR_ID_PREFIX,
  MATERIALIZATION_RETRY_DELAYS_MS,
  MATERIALIZATION_RETRY_MAX_ATTEMPTS,
  MATERIALIZATION_RETRY_SKIP_REASON_MAX_LENGTH,
  type NotifyDispatchResult,
  type NotHeldObservation,
  type MonitorRuntimeState,
  type NotifyRuntimeState,
  type DeliveryLifecycle,
  type SessionHookState,
} from './types.js';
import { POST_MONITOR_ID, postMessageInputSchema } from './message-policy.js';
import { schedulingDefaults } from './scheduling-defaults.js';
import { cronMatchesDate, monitorCronMatchesDate } from './cron.js';
import { maxConcurrentEvaluations } from './evaluation-limit.js';
import { monitorKeyWarnings } from '../schema/unknown-keys.js';
import {
  resolveMonitorCadenceForSource,
  type MonitorCadence,
} from './monitor-cadence.js';
export { cronMatchesDate } from './cron.js';

/**
 * Two valid same-id files compete for one notify route. The internal marker
 * lets read-only diagnosis report this specific refusal while tick propagates
 * the existing error and every unrelated failure retains its normal behavior.
 */
class AmbiguousNotifyDefinitionError extends Error {}

const DEFAULT_HIGH_URGENCY_SETTLE_MS =
  schedulingDefaults.highUrgencyClaimSettleMs;
const MAX_RECAP_EVENTS = 10;

export { isVerifyScratchObjectKey };

/**
 * Per-session inactivity threshold for a session whose liveness cannot be
 * verified (002 §6.2 / 007 §4.4): no verified surface with host pid evidence.
 * It is the interim bound for a host that vanishes without an explicit close.
 * Distinct from the daemon-wide idle self-termination (002 §10.2). Overridable
 * through the runtime constructor for deterministic tests.
 */
export const DEFAULT_SESSION_DORMANCY_MS = 30 * 60 * 1_000;

/**
 * A consumer's read rewrites an active session's activity time at most this
 * often, so frequent polls do not each need the writer lock. A shorter injected
 * dormancy threshold lowers it to a tenth of that threshold (002 §6.2).
 */
const SESSION_READ_WRITE_INTERVAL_MS = 60_000;

/** A store that cannot be written right now, as opposed to a faulty write. */
function isUnwritableStoreError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error instanceof Database.SqliteError &&
    /^SQLITE_(BUSY|LOCKED|FULL|READONLY|IOERR)(_|$)/.test(error.code)
  ) {
    return true;
  }
  return isUnwritableStoreError(error.cause);
}

/**
 * How long a suspended session is kept before the sweep retires it (002
 * §6.3). The expiry is computed once, at suspension, and stored on the session
 * so `session list` advertises exactly what the sweep applies. A fixed time,
 * not a count cap, is the owner's choice. Overridable through the runtime
 * constructor's `hostLiveness.suspensionRetentionMs`.
 */
export const DEFAULT_SUSPENSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * Host-process liveness policy (002 §6.3, Refs #396). Every field is optional:
 * the defaults are the code-level verified list (empty until a live trace
 * verifies a surface), the platform process reader and a 7-day retention.
 */
export interface HostLivenessOptions {
  /**
   * Surfaces whose host-process evidence may suspend a session. Defaults to
   * the code-level list; the `AGENTMONITORS_INTERNAL_VERIFIED_HOST_SURFACES`
   * environment variable never reaches it. Tests inject their own.
   */
  verifiedSurfaces?: ReadonlySet<string>;
  /** Reads one process for the liveness check; tests inject a fake table. */
  readProcess?: HostAncestryReader;
  /** How long a suspension lasts before the session is retired. */
  suspensionRetentionMs?: number;
}

const EXPLAIN_STAGE_LABELS: Record<MonitorExplainStageId, string> = {
  definition: 'Definition',
  scheduling: 'Scheduling',
  observation: 'Observation',
  notify: 'Notify state',
  materialization: 'Materialization',
  delivery: 'Projection and delivery',
};

/**
 * Tally projections belonging to current lead sessions. Retained projections
 * survive role changes, and net suppression takes precedence over delivery state.
 */
function deliveryCountKey(
  projection: MonitorDeliveryProjection,
): keyof DoctorDeliveryCounts | undefined {
  if (projection.sessionRole !== 'lead') return undefined;
  return projection.netSuppressed ? 'netSuppressed' : projection.deliveryState;
}

/**
 * Extract the per-source configuration from a monitor's `watch` block. This is
 * the `watch` object minus the `type` key, which is passed to source plugins as
 * their config (matching the old `scope` contract).
 */
function watchConfig(watch: Record<string, unknown>): Record<string, unknown> {
  const { type: _type, ...config } = watch;
  return config;
}

/** What explain says about a throttle policy's discards (002 §4.2). */
function discardedByThrottle(count: string): string {
  return `throttle discarded ${count} observation(s) since the last one it emitted; they will not be delivered.`;
}

/** Describe the monitor's effective cadence (001 §3.1). */
function describeCadence(cadence: MonitorCadence): string {
  return cadence.kind === 'cron'
    ? `cron '${cadence.cron}' (${cadence.timezone})`
    : cadence.description;
}

/**
 * Semantic, transport-neutral body for a coalesced normal/low-urgency reminder
 * (002 §9.2/§9.3). This is the message a `DeliveryClaim` with no event bodies
 * carries.
 *
 * Two properties keep the reminder usable across delivery transports (002 §9.2):
 *
 * 1. **No product-name attribution.** Attribution is a property of the delivery
 *    SURFACE, owned by each transport — the hook adapter prefixes its own label
 *    (its `additionalContext` arrives unlabeled), while the channel adds none
 *    (its `<channel source="agentmonitors">` tag already names the source).
 *    Emitting "AgentMon" here double-attributed the channel. So the runtime,
 *    per the host-agnostic-core rule, emits only the semantic message.
 * 2. **Use runtime delivery terms.** Refer to the current session's pending
 *    events (002 §12).
 *
 * **No CLI verb, either (PR #445 review, finding 2).** A prior revision of
 * this function also embedded the concrete `agentmonitors events list`/`ack`
 * commands — but the CHANNEL transport pushes this string verbatim into its
 * `<channel>` tag body, and a channel-connected agent acknowledges through the
 * `agentmon_ack` MCP tool (`channel.ts`), not the CLI. Baking one transport's
 * verb into the shared, transport-neutral message put conflicting
 * instructions on the channel surface. Each transport now supplies its OWN
 * concrete action step, with its OWN sessionId/socket already available on the
 * `DeliveryClaim`/render options: the hook transport appends
 * `agentmonitors events list`/`ack` commands (`hook-deliver-render.ts`'s
 * `buildHookReminderActionStep`); the channel transport points at its
 * `agentmon_ack` tool (`channel-render.ts`). This keeps the runtime
 * host-agnostic (AP6) while still leaving each delivered payload
 * self-sufficient and actionable (issue #438) — the acknowledge step just
 * moves from this shared sentence to each transport's own phrasing (issue
 * #434 is unaffected: every transport's phrasing still names it).
 */
function reminderMessage(): string {
  return 'Monitored changes are pending.';
}

/**
 * Appended to a `turn-interruptible` high-urgency delivery's message when a
 * normal-urgency reminder is ALSO due in the same call (issue #441 —
 * cross-monitor coalescing). Reuses the exact transport-neutral
 * {@link reminderMessage} body so the coalesced reminder reads identically to a
 * standalone normal reminder — just one more line of the same message rather
 * than a separate delivery. Per #445's wording contract (002 §9.2 / 006
 * §5.1.1) this shared suffix carries ONLY the semantic body — no product
 * prefix, no CLI/tool verb. Each transport appends its own acknowledge action
 * step (hook: `agentmonitors events ack`; channel: `agentmon_ack`) from the
 * claim's `coalescedReminder` field when it renders the footer.
 */
const COALESCED_NORMAL_SUFFIX = `\n\n${reminderMessage()}`;

function unreadDetailsCommand(sessionId: string): string {
  return `agentmonitors events list --session ${sessionId} --unread --format json`;
}

function fullHistoryCommand(sessionId: string): string {
  return `agentmonitors events list --session ${sessionId} --format json`;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  // Hook-state files may reveal pending-work titles, so they are written
  // owner-only inside an owner-only session directory (issue #292).
  writePrivateFileAtomic(filePath, JSON.stringify(payload, null, 2));
}

/**
 * Update a dormant session's file without ever creating its directory, which
 * another process can remove at any moment (002 §8, issue #852). A file whose
 * content would not change is left alone, so it cannot obstruct that removal.
 */
function updateDormantHookState(
  filePath: string,
  payload: Record<string, unknown>,
): void {
  const undated = (value: object) => ({ ...value, updatedAt: undefined });
  try {
    // Tighten what an earlier version left readable (002 §3.1).
    restrictExistingPathMode(path.dirname(filePath), PRIVATE_DIR_MODE);
    restrictExistingPathMode(filePath, PRIVATE_FILE_MODE);
    const current: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    if (
      typeof current === 'object' &&
      current !== null &&
      isDeepStrictEqual(undated(current), undated(payload))
    )
      return;
  } catch {
    // Missing or unreadable: the write below decides.
  }
  try {
    replacePrivateFile(filePath, JSON.stringify(payload, null, 2));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
}

function monitorIdFromFilePath(filePath: string): string {
  const base = path.basename(filePath);
  return base === 'MONITOR.md'
    ? path.basename(path.dirname(filePath))
    : path.parse(filePath).name;
}

/**
 * The source outcome a history row reports: its `result`, except that a
 * `triggered` row whose events came from retained or held work carries the
 * source's own `no-files-matched` or `rebaselined` as `sourceOutcome` (002 §15).
 */
function latestObservationOutcome(
  row: ObservationHistoryRecord,
): ObservationHistoryRecord['result'] {
  const sourceOutcome = row.observationData['sourceOutcome'];
  return row.result === 'triggered' &&
    (sourceOutcome === 'no-files-matched' || sourceOutcome === 'rebaselined')
    ? sourceOutcome
    : row.result;
}

function explainStage(
  id: MonitorExplainStageId,
  status: MonitorExplainStageStatus,
  reason: string,
  details?: Record<string, unknown>,
): MonitorExplainStage {
  return {
    id,
    label: EXPLAIN_STAGE_LABELS[id],
    status,
    reason,
    ...(details ? { details } : {}),
  };
}

/**
 * Severity rank for explain stage statuses. Higher = more severe.
 * A healthy/ok stage must NEVER mask a downstream failure or pending.
 * Ranking: failure(3) > pending(2) > healthy(1) > ok(0).
 */
const STAGE_STATUS_SEVERITY: Record<MonitorExplainStageStatus, number> = {
  ok: 0,
  healthy: 1,
  pending: 2,
  failure: 3,
};

function explainVerdict(stages: MonitorExplainStage[]): {
  status: MonitorExplainStageStatus;
  stage: MonitorExplainStageId;
  reason: string;
} {
  // Select the highest-severity stage. failure > pending > healthy > ok.
  // Using `find(status !== 'ok')` was the regression introduced in #98: a
  // healthy Observation stage (status='healthy', not 'ok') would short-circuit
  // and mask a downstream failure or pending (#149).
  let worst: MonitorExplainStage | undefined;
  for (const stage of stages) {
    if (
      worst === undefined ||
      STAGE_STATUS_SEVERITY[stage.status] > STAGE_STATUS_SEVERITY[worst.status]
    ) {
      worst = stage;
    }
  }
  const stage = worst ?? stages[stages.length - 1];
  return {
    status: stage?.status ?? 'ok',
    stage: stage?.id ?? 'delivery',
    reason: stage?.reason ?? 'Monitor delivered successfully.',
  };
}

/**
 * Explain reasons are display text, not a replacement for source audit bytes.
 * Keep legacy errors to one terminal-safe line and 512 Unicode code points,
 * including the truncation marker. CLI history mirrors this private policy
 * without expanding the core plugin API with a presentation-only helper.
 */
function displayObservationError(
  value: unknown,
  limit = 512,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = stripVTControlCharacters(value)
    // eslint-disable-next-line no-control-regex -- Remove literal terminal control bytes from legacy diagnostics.
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const points = Array.from(line);
  return points.length > limit
    ? `${points.slice(0, limit - 3).join('')}...`
    : line || undefined;
}

const URGENCY_BY_RANK = ['low', 'normal', 'high'] as const satisfies Urgency[];
const URGENCY_RANK: Record<Urgency, number> = {
  low: 0,
  normal: 1,
  high: 2,
};

/**
 * Resolve the effective urgency for a single observation: clamp the source's
 * per-observation `salience` (defaulting to the band's low bound when absent)
 * into the monitor's authored `urgency` band `[lo, hi]`.
 *
 * - No `salience` → the band's low bound (the authored base urgency).
 * - `salience` within the band → the salience escalates (or de-escalates)
 *   within it.
 * - `salience` above the band → clamped to `hi`; below the band → clamped to
 *   `lo`.
 *
 * A degenerate band (a bare scalar `urgency`, so `lo === hi`) can never be
 * escalated — every salience clamps back to the single authored level,
 * preserving PP5 and full backward compatibility.
 *
 * @see docs/specs/002-runtime-delivery.md §4.1
 */
function effectiveObservationUrgency(
  monitor: MonitorDefinition,
  observation: Observation,
): Urgency {
  const lo = monitor.frontmatter.urgency;
  // `urgencyMax` may be absent on a monitor snapshot hydrated from pre-upgrade
  // persisted state (before the range-urgency change was deployed). Treat a
  // missing value as a degenerate band (`hi === lo`) — the observation can never
  // escalate, and we return the base urgency. This is the same semantics as a
  // bare scalar urgency (full backward compat). See 002 §3 restart-safety note.
  // The cast to `Urgency | undefined` is intentional: at compile time
  // `MonitorFrontmatter.urgencyMax` is always `Urgency`, but pre-upgrade
  // deserialized JSON may lack the field entirely.
  const hi = (monitor.frontmatter.urgencyMax as Urgency | undefined) ?? lo;
  const desired = observation.salience ?? lo;
  const rank = Math.min(
    Math.max(URGENCY_RANK[desired], URGENCY_RANK[lo]),
    URGENCY_RANK[hi],
  );
  // rank is clamped into [lo, hi] ⊆ [0, 2], so this lookup is always defined.
  return URGENCY_BY_RANK[rank] ?? lo;
}

/**
 * Sorts object keys recursively so equal values serialize identically whatever
 * order, or whitespace, the author wrote them in.
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  return value;
}

/** Reservations this process armed and has not settled yet (002 §2.2). */
const armedSourceStarts = new Set<string>();

/**
 * How long a reservation without comparable identity evidence is trusted while
 * its PID is in use (002 §2.2). A start is armed for one definition reread, which
 * takes milliseconds, and its token is checked again before the source call, so
 * a slower owner that loses it does not start the source twice.
 */
const UNIDENTIFIED_RESERVATION_TTL_MS = 10 * 60_000;

/** This process's start identity; null once it is known to be unreadable. */
let ownStartIdentity: string | null | undefined;

/**
 * A unique reservation token that also names this process's start identity
 * (008 §5.3). Older versions compare tokens only for equality.
 */
function createSourceReservation(): string {
  if (ownStartIdentity === undefined)
    ownStartIdentity = readProcessStartIdentity(process.pid) ?? null;
  return ownStartIdentity === null ? ulid() : `${ulid()}@${ownStartIdentity}`;
}

/** Whether the process that armed a reservation can still resume it (002 §2.2). */
function sourceDispatcherIsAlive(
  pid: number,
  reservation: string | null,
  armedAtMs: number,
  nowMs: number,
): boolean {
  // Another process can have used this PID before a restart, so only a
  // reservation made here is live.
  if (pid === process.pid)
    return reservation !== null && armedSourceStarts.has(reservation);
  const current = readProcessStartIdentity(pid);
  if (current === null) return false;
  const recorded = reservation?.split('@')[1];
  if (recorded !== undefined && current !== undefined)
    return recorded === current;
  // Written by an older version, or no identity evidence on this platform.
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
  }
  return (
    nowMs - armedAtMs < UNIDENTIFIED_RESERVATION_TTL_MS &&
    !clockSteppedBackSince(armedAtMs, nowMs)
  );
}

/** Interval changes only scheduling; cron and timezone can also shape source output (002 §5.4). */
const SCHEDULING_ONLY_WATCH_KEYS: readonly string[] = ['interval'];

/** Legacy retained revisions may lack permission or contain invalid data. */
function permitsWake(value: unknown): boolean {
  return value === true;
}

/**
 * A short content fingerprint of the parts of a monitor's definition that decide
 * what an event IS: how it was observed, what it carries, and how it is
 * presented (issue #451).
 *
 * Included, with the reason each can change a stored or delivered event:
 * - `urgency`, `urgencyMax`: the event's delivery urgency.
 * - the body (`instructions`): the delivered body when the source supplies none.
 * - `name`: the delivered title (`name` wins over the source's title, 002 §5.4).
 * - `watch` minus {@link SCHEDULING_ONLY_WATCH_KEYS}: the source and its
 *   configuration (command, query, globs, ...) decide the payload and `objectKey`.
 * - `shape` and `payload`: derive facts, render the snapshot, and transform the
 *   delivered payload before diffing, so they change the stored snapshot, diff
 *   and payload.
 * - `baselineStrategy`: stored on the event and decides how each recipient's
 *   catch-up span is collapsed at delivery.
 *
 * Excluded because they change neither the observation nor the delivered text:
 * `notify` (when events materialize, not what they contain), `tags` (a label
 * used only to filter `events list`), and the scheduling keys above.
 *
 * Objects are hashed in canonical key order, so key order and whitespace in the
 * source file do not matter; array order does.
 *
 * Persisted on each materialized event and recomputed from the CURRENT monitor in
 * `explainMonitor`, so the two can be compared without touching the event's own
 * stored fields. A read-only diagnostic aid, never a second source of truth for
 * delivery content.
 *
 * @see docs/specs/002-runtime-delivery.md §5.3
 */
function definitionFingerprint(monitor: MonitorDefinition): string {
  const frontmatter = monitor.frontmatter;
  const watch = Object.fromEntries(
    Object.entries(frontmatter.watch).filter(
      ([key, value]) =>
        frontmatter.cadence !== undefined ||
        typeof value !== 'string' ||
        !SCHEDULING_ONLY_WATCH_KEYS.includes(key),
    ),
  );
  const material = JSON.stringify(
    canonicalize({
      urgency: frontmatter.urgency,
      urgencyMax: frontmatter.urgencyMax,
      instructions: monitor.instructions,
      name: frontmatter.name,
      watch,
      shape: frontmatter.shape,
      payload: frontmatter.payload,
      baselineStrategy: frontmatter.baselineStrategy,
    }),
  );
  return createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/**
 * Capture an arriving observation. `precedingMs` is the latest observation time
 * among its object's work that was admitted before it was observed
 * ({@link AgentMonitorRuntime.precedingObservationMs}). An observation dated
 * before that follows a clock step, so it takes that time and orders last
 * (002 §1.1.7); `acquiredAtMs` then keeps the clock's own reading.
 */
function serializeObservation(
  monitor: MonitorDefinition,
  observation: Observation,
  observedAt: Date,
  acquiredAtMs?: number,
  precedingMs = -Infinity,
): StoredObservationEnvelope {
  const stepped = precedingMs > observedAt.getTime();
  const readAtMs = acquiredAtMs ?? (stepped ? observedAt.getTime() : undefined);
  return {
    monitor,
    observation,
    observedAt: stepped ? new Date(precedingMs) : observedAt,
    ...(readAtMs !== undefined ? { acquiredAtMs: readAtMs } : {}),
    effectiveUrgency: effectiveObservationUrgency(monitor, observation),
  };
}

/**
 * Longest observation title, in code points, a not-held outcome message
 * carries. It is well below the 512-code-point display cap that history and
 * explain apply to the whole message, so a long title can never push the
 * start of the serializer's reason out of the human views; a long reason can
 * still be cut there, while the stored row keeps it whole (002 §4.7).
 */
const NOT_HELD_TITLE_LIMIT = 200;

/**
 * Admission check for held notify work (002 §4.7). Debounce and rollup holds
 * persist their envelopes as JSON in `monitor_state.notify_state`, so an
 * envelope `JSON.stringify` cannot encode (a BigInt, a cyclic reference, a
 * throwing `toJSON` or getter) would make every later state write for the
 * monitor fail. The check runs the same serializer the hold write uses, once,
 * where an envelope would join a hold; an envelope that passes stays
 * serializable inside every later hold write.
 *
 * Limit: the hold write serializes the envelope again, so the check proves
 * serializability only for values that serialize the same way twice. A
 * non-deterministic accessor (one that returns a BigInt only on a later read)
 * can still pass this check and fail the later write; that is not defended.
 *
 * Total by construction: building the outcome text never throws, even when
 * the serializer threw a value whose own `toString` throws. Such a reason
 * falls back to a fixed string.
 *
 * Returns `undefined` when the envelope can be held, otherwise the complete
 * single-line `errored` outcome text naming the observation, the strategy and
 * the serializer's reason.
 */
function notHeldReason(
  envelope: StoredObservationEnvelope,
  strategy: 'debounce' | 'rollup',
): string | undefined {
  try {
    JSON.stringify(envelope);
    return undefined;
  } catch (error) {
    let reason: string | undefined;
    try {
      reason = displayObservationError(
        error instanceof Error ? error.message : String(error),
      );
    } catch {
      // A hostile thrown value whose conversion to text throws: use the fixed
      // reason rather than let the refusal itself escape and wedge the monitor.
    }
    let title: string | undefined;
    try {
      title = displayObservationError(
        envelope.observation.title,
        NOT_HELD_TITLE_LIMIT,
      );
    } catch {
      // Same guard for a title that is not a plain string.
    }
    return `Observation "${title ?? '(untitled)'}" was not held for ${strategy}: it cannot be serialized (${reason ?? 'unknown serialization error'}).`;
  }
}

function hydrateStoredObservationEnvelope(
  envelope: StoredObservationEnvelope,
): StoredObservationEnvelope {
  return {
    monitor: envelope.monitor,
    observation: envelope.observation,
    observedAt:
      envelope.observedAt instanceof Date
        ? envelope.observedAt
        : new Date(envelope.observedAt),
    ...(envelope.acquiredAtMs !== undefined
      ? { acquiredAtMs: envelope.acquiredAtMs }
      : {}),
    // Restart-safety / upgrade backfill (002 §3, issue #109): a debounce batch
    // persisted BEFORE the range-urgency upgrade will have no `effectiveUrgency`
    // field on its envelopes. Recompute it from the envelope's `monitor` +
    // `observation` so the materialized event row is never written with
    // `undefined` urgency. `effectiveObservationUrgency` degrades cleanly when
    // the hydrated monitor snapshot itself lacks `urgencyMax` (old monitor).
    // The cast to `Urgency | undefined` is intentional: at compile time
    // `StoredObservationEnvelope.effectiveUrgency` is always `Urgency`, but
    // pre-upgrade deserialized JSON may lack the field entirely.
    effectiveUrgency:
      (envelope.effectiveUrgency as Urgency | undefined) ??
      effectiveObservationUrgency(envelope.monitor, envelope.observation),
  };
}

/** Pacing origin: precise source return, or the end of the legacy recorded second. */
function latestEventObservationMs(event: MonitorEventRecord): number {
  return event.acquiredAt?.getTime() ?? event.createdAt.getTime() + 999;
}

/**
 * How far a recorded instant may lead the current time before it shows that the
 * system clock stepped back (002 §2.1). Legacy instants stored in whole seconds
 * are read as the end of their second, so they can lead by just under this.
 */
const CLOCK_STEP_TOLERANCE_MS = 1_000;

/** Whether the clock stepped back since `recordedMs` was recorded (issue #885). */
function clockSteppedBackSince(recordedMs: number, nowMs: number): boolean {
  return recordedMs - nowMs > CLOCK_STEP_TOLERANCE_MS;
}

/**
 * After the clock steps back, cap stored notify deadlines at `nowMs` plus their
 * policy's window (002 §2.1). The proof of a step is a recorded observation in
 * the future: a guard is set by the same write as `lastObservationAt`. A long
 * deadline alone proves nothing, because a guard saved before policies were
 * recorded can come from an earlier, longer one (002 §4.6). Returns the stored
 * state itself when nothing changed. Callers persist a changed state, so the
 * capped deadline is fixed. `nowMs` is the current time, never an earlier tick
 * start, which a deadline set since then could legitimately exceed.
 */
function capNotifyDeadlines(
  monitor: MonitorDefinition,
  stored: Pick<MonitorRuntimeState, 'notifyState' | 'lastObservationAt'>,
  nowMs: number,
): NotifyRuntimeState {
  const state = stored.notifyState;
  const recordedMs = [
    stored.lastObservationAt?.getTime() ?? 0,
    ...(state.pendingDebounce?.observations ?? []).map(
      (envelope) =>
        envelope.acquiredAtMs ?? new Date(envelope.observedAt).getTime(),
    ),
  ];
  if (!recordedMs.some((ms) => clockSteppedBackSince(ms, nowMs))) return state;
  // The policy that holds: authored, or the `high` default. A changed policy
  // has already drained its holds and cleared its guards (002 §4.6).
  const notify = defaultNotifyConfigForUrgency(
    'high',
    monitor.frontmatter.notify,
  );
  const cap = (deadline: string, window: string): string => {
    const latest = nowMs + parseDuration(window);
    return Date.parse(deadline) > latest
      ? new Date(latest).toISOString()
      : deadline;
  };
  if (notify?.strategy === 'debounce' && state.pendingDebounce) {
    const dueAt = cap(state.pendingDebounce.dueAt, notify['settle-for']);
    if (dueAt !== state.pendingDebounce.dueAt)
      return { ...state, pendingDebounce: { ...state.pendingDebounce, dueAt } };
  }
  if (notify?.strategy === 'throttle' && state.suppressedUntil) {
    const suppressedUntil = cap(state.suppressedUntil, notify['suppress-for']);
    if (suppressedUntil !== state.suppressedUntil)
      return { ...state, suppressedUntil };
  }
  return state;
}

/**
 * Whether a retained retry's backoff has not elapsed (002 §2.7). A deadline
 * further ahead than its own backoff allows was set before the clock stepped
 * back, so the retry is due.
 */
function isBackingOff(
  retry: MaterializationRetryRecord,
  now: Date,
): retry is MaterializationRetryRecord & { nextAttemptAt: Date } {
  if (retry.nextAttemptAt === null) return false;
  const nextMs = retry.nextAttemptAt.getTime();
  const backoffMs = MATERIALIZATION_RETRY_DELAYS_MS[retry.attemptCount] ?? 0;
  return (
    nextMs > now.getTime() &&
    // Stored deadlines are rounded up to a whole second.
    !clockSteppedBackSince(nextMs - backoffMs, Date.now())
  );
}

/**
 * A direct post is eligible as soon as it is pending; monitor events wait from
 * the conservative timestamp. An event acquired before the clock stepped back
 * is settled: its real age is unknown and must not depend on the step's size.
 */
function isSettledHigh(event: MonitorEventRecord, nowMs: number): boolean {
  const observedMs = latestEventObservationMs(event);
  return (
    event.monitorId === POST_MONITOR_ID ||
    nowMs - observedMs >= DEFAULT_HIGH_URGENCY_SETTLE_MS ||
    clockSteppedBackSince(observedMs, nowMs)
  );
}

function summarizeEvents(
  events: { title: string; summary: string; newer: string | undefined }[],
): string {
  return events
    .map((event, index) => {
      const detail = event.summary || event.title;
      const newer =
        event.newer === undefined
          ? ''
          : ` (not the latest; a newer change to the same object is recorded: ${event.newer})`;
      return `${String(index + 1)}. ${detail}${newer}`;
    })
    .join('\n');
}

/**
 * Build the recipient-visible summary for one event (G14, 002 §1.1.8): prefer
 * the per-session Interpret digest when present (the agentic gate produced a
 * cheap digest for this recipient), otherwise fall back to the deterministic
 * `summary` → `body` → `title` chain. Shared by the claim and preview paths so
 * a previewed event and its eventual claim render identically.
 */
function recipientSummary(
  event: MonitorEventRecord,
  digests: Map<string, string>,
): string {
  return digests.get(event.id) ?? (event.summary || event.body || event.title);
}

/**
 * Sources whose snapshot is the observed value itself, so a `high` delivery
 * with no diff can show it (002 §9.1).
 */
const VALUE_FALLBACK_SOURCES = new Set(['command-poll', 'api-poll']);

/**
 * Map a delivered {@link MonitorEventRecord} into the {@link DeliveryEventSummary}
 * a transport receives. Kept in one place so the claim path and the delivery
 * preview (issue #299) emit byte-identical event summaries.
 *
 * `perRecipientDiffs` maps each surfaced event id → the delta THIS recipient
 * is delivered, computed from its OWN baseline cursor
 * ({@link RuntimeStore.deliveryDiffs}, 002 §1.1.2). Surfacing the per-recipient delta — not the shared
 * latest-snapshot delta on `MonitorEventRecord.diffText` — is what keeps the
 * change summary correct under divergent recipient cursors: a session last seen
 * at `a1` receives the full `a1→a3` span, while a session already caught up to
 * `a2` receives only `a2→a3` from the same shared observation (session isolation,
 * issue #436). The shared `MonitorEventRecord.diffText` is used only as the
 * legacy fallback for pre-G10 rows whose per-recipient column is NULL (mirroring
 * the explain projection).
 */
function toDeliveryEventSummary(
  event: MonitorEventRecord,
  digests: Map<string, string>,
  perRecipientDiffs: ReadonlyMap<string, string | null>,
  newerEvents: ReadonlyMap<string, DeliveryNewerEvent>,
): DeliveryEventSummary {
  // Per-recipient delta (this session's own baseline span) when present; the
  // shared latest-snapshot delta only for legacy NULL rows (issue #436).
  const diffText = perRecipientDiffs.get(event.id) ?? event.diffText;
  const newerEvent = newerEvents.get(event.id);
  return {
    eventId: event.id,
    workspacePath: event.workspacePath,
    wakeOnDelivery: event.wakeOnDelivery ?? false,
    monitorId: event.monitorId,
    title: event.title,
    summary: recipientSummary(event, digests),
    // The deterministic per-object detail, deliberately NOT digest-preferring
    // (unlike `summary` above): a transport naming which object this event is
    // about must not lose identity to a digest that carries none (issue #449
    // review).
    objectDetail: event.summary,
    urgency: event.urgency,
    createdAt: event.createdAt.toISOString(),
    body: event.body,
    // Surface the change summary when the recipient has one; a transport bounds
    // it before rendering (issue #436). Prefer `undefined` over `null` on the
    // delivery summary (optional-field convention), so omit it for a null diff.
    ...(diffText ? { diffText } : {}),
    ...(!diffText &&
    event.urgency === 'high' &&
    VALUE_FALLBACK_SOURCES.has(event.sourceName) &&
    event.snapshotText !== null
      ? boundCurrentValue(event.snapshotText)
      : {}),
    ...(newerEvent ? { newerEvent } : {}),
  };
}

/** Bound on `DeliveryEventSummary.currentValue`, in UTF-16 code units. */
const MAX_CURRENT_VALUE = 4096;

/** A source can return megabytes, which must not ride every claim reply. */
function boundCurrentValue(
  value: string,
): Pick<DeliveryEventSummary, 'currentValue' | 'currentValueTruncated'> {
  if (value.length <= MAX_CURRENT_VALUE) return { currentValue: value };
  return {
    currentValue: cutAtCodePoint(value, MAX_CURRENT_VALUE),
    currentValueTruncated: true,
  };
}

/** The first `max` UTF-16 code units, without splitting a surrogate pair. */
function cutAtCodePoint(value: string, max: number): string {
  const last = value.charCodeAt(max - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** Bound on `DeliveryNewerEvent.summary`, in UTF-16 code units. */
const MAX_NEWER_EVENT_SUMMARY = 200;

/** One bounded line, so source text cannot start a line of its own (002 §9.5). */
function newerEventSummary(text: string): string {
  const line = text.replace(/[\s\u0085]+/g, ' ').trim();
  return line.length <= MAX_NEWER_EVENT_SUMMARY
    ? line
    : `${cutAtCodePoint(line, MAX_NEWER_EVENT_SUMMARY - 1)}…`;
}

/**
 * Mutable per-tick accumulator shared by {@link AgentMonitorRuntime.tick} and its
 * per-monitor helper `evaluateMonitorOnTick`, mirroring the four arrays a
 * {@link RuntimeTickResult} is built from.
 */
function epochMinute(ms: number): number {
  return Math.floor(ms / schedulingDefaults.scheduleTickMs);
}

interface TickAccumulator {
  evaluated: string[];
  emittedEventIds: string[];
  erroredObservations: ErroredObservation[];
  skippedMonitors: RuntimeTickResult['skippedMonitors'];
  /**
   * `RuntimeTickOptions.force` for this tick (issue #801): bypass the
   * not-due check and release held debounce batches. Always `false` for a
   * watcher's startup accumulator.
   */
  force: boolean;
}

/** Committed event plus its exact recipient set for post-commit interpretation. */
interface MaterializedObservation {
  monitor: MonitorDefinition;
  event: MonitorEventRecord;
  diffText: string | null;
  projectedSessionIds: string[];
}

/**
 * A dispatched observation that did not become an event in its span. Each one
 * has exactly one durable outcome, committed with the span's source/notify
 * state (002 §2): either a retained outbox row (the failed envelope and every
 * later sibling, in order), or, when the outbox cannot take that whole suffix,
 * a terminal `errored` observation-history row naming why it was not retained.
 */
interface MaterializationFailure {
  envelope: StoredObservationEnvelope;
  message: string;
  /** True when the retry outbox holds this envelope for a later attempt. */
  retained: boolean;
  /**
   * True only for the first failed write of a retained suffix, which gets a
   * best-effort post-commit `errored` audit row. Deferred siblings get none,
   * and an unretained failure's `errored` row was already committed in-span.
   */
  auditError: boolean;
}

/** Admission outcome distinguishes committed event ids from durable retry obligations. */
interface MaterializationSpanResult {
  emittedEventIds: string[];
  failures: MaterializationFailure[];
}

/** Inputs shared by durable admission and its best-effort post-commit reporting. */
interface MaterializationSpanOptions {
  /** Raw source count before shaping/pacing, used only for audit classification. */
  observed: number;
  /**
   * How many of the `observed` observations a hold refused (002 §4.7). Each
   * has its own `errored` loss row from the admission transaction, so they do
   * not count toward `suppressed`, and a span made only of them writes no
   * batch row. Kept apart from `notRetainedCount` because the cause differs,
   * but both are loss: a batch row with either count supersedes no drop.
   */
  notHeld?: number;
  /**
   * How many of the `observed` observations a throttle cooldown discarded, with
   * the `suppress-for` that discarded them. Recorded on the batch row so
   * explain can count them (002 §4.2) without changing persisted notify state.
   */
  throttle?: { discarded: number; suppressFor: string };
  workspacePath: string;
  nextMonitorState: {
    sourceState?: unknown;
    notifyState: PolicyNotifyState;
    lastObservationAt?: Date | null;
  };
  sourceOutcome?: 'rebaselined' | 'no-files-matched';
  /** The source's own failure for this run; the batch row records `errored`. */
  sourceFailure?: string;
  /** A nonzero exit that was still a usable result; the batch row records it. */
  sourceExitCode?: number;
  /** Restricts ephemeral monitor projections to their declaring session. */
  ephemeralSessionId?: string;
  /**
   * Retries the same tick's drain completed for this monitor (002 §2.7). The
   * span's batch row counts them, so the tick records one row, not two.
   */
  drained?: DrainedHistory;
}

/**
 * Events a tick's retained-work drain committed for one monitor that no
 * `observation_history` row counts yet (002 §2.7, §15). A tick records one
 * outcome row per monitor: the batch row of a span admitted later in the same
 * tick absorbs the count, and otherwise
 * {@link AgentMonitorRuntime.recordDrainedHistory} writes it as its own
 * `triggered` row. Either way the count is then zero, so it is never recorded
 * twice. Ticks only; a watcher's drain is not a tick and records no batch row.
 */
interface DrainedHistory {
  monitorId: string;
  workspacePath: string;
  sourceName: string;
  count: number;
}

/** Deterministic span result; interpretation may use it only after outer commit. */
interface DurableMaterializationSpan {
  materialized: MaterializedObservation[];
  failures: MaterializationFailure[];
}

/** Match the persisted source baseline representation without retaining source-mutable objects. */
function sourceStateToken(state: unknown): string {
  return JSON.stringify(state ?? {});
}

/**
 * How a returned result's run went (003 §2.9). A failed run has no exit status
 * to add; a usable result from a nonzero exit keeps it for `monitor explain`.
 */
function runVerdict({ failure, execution }: ObservationResult): {
  sourceFailure?: string;
  sourceExitCode?: number;
} {
  if (failure !== undefined) return { sourceFailure: failure };
  return execution?.failed && execution.exitCode !== undefined
    ? { sourceExitCode: execution.exitCode }
    : {};
}

/**
 * A source rejects with this error name when shutdown cut its run short. That
 * is not an outcome of the watched target, so nothing is recorded (003 §2.9).
 */
function isObservationCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === 'ObservationCancelledError';
}

/** Require an explicit finite source batch at the untyped plugin boundary. */
function isObservationBatch(value: unknown): value is ObservationResult {
  return (
    value !== null &&
    typeof value === 'object' &&
    'observations' in value &&
    Array.isArray(value.observations) &&
    value.observations.every(
      (observation: unknown) =>
        observation !== null &&
        typeof observation === 'object' &&
        'title' in observation &&
        typeof observation.title === 'string',
    )
  );
}

/** Preserve a useful failure description without assuming the thrown value is an Error. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Which observation a loss names, for one-line display: `observation 300 of 600 (object-299, "Title")`. */
function describeUnretainedObservation(
  loss: UnretainedObservationLoss,
): string {
  const position =
    loss.position !== undefined
      ? `observation ${String(loss.position)}${loss.spanSize !== undefined ? ` of ${String(loss.spanSize)}` : ''}`
      : 'an observation';
  const identity = [
    ...(loss.objectKey !== undefined ? [loss.objectKey] : []),
    ...(loss.title !== undefined ? [`"${loss.title}"`] : []),
  ];
  return identity.length > 0
    ? `${position} (${identity.join(', ')})`
    : position;
}

/**
 * Explain's materialization-stage reason for outstanding loss (002 §10.7).
 * One wording covers every kind of loss; the newest loss's own error says why
 * it was lost (an outbox drop or a hold refusal).
 */
function unretainedLossReason(loss: UnretainedObservationLoss): string {
  const error = displayObservationError(loss.error);
  return `${String(loss.count)} observation(s) were dropped because the runtime could not keep them; the newest, ${describeUnretainedObservation(loss)}, failed: ${error ?? 'no error was recorded'}`;
}

/** Wire-stable details: ISO timestamps, so socket and in-process reports agree. */
function unretainedLossDetails(
  loss: UnretainedObservationLoss,
): Record<string, unknown> {
  return {
    unretainedObservationLoss: {
      ...loss,
      recordedAt: loss.recordedAt.toISOString(),
    },
  };
}

/**
 * The durable outcome of an observation admission dropped because the retry
 * outbox could not retain its ordered suffix (002 §2 and `observation_history`).
 * It names which observation was lost (its position in the span, and its
 * `objectKey`/`title` when they are strings) so separate drops stay
 * distinguishable, and marks the row `notRetained` for diagnostics. Every text
 * field is control-normalized and capped like retry errors; the payload is
 * never copied. The materialization error is shortened, if needed, so the
 * `Not retained for retry:` reason always fits the cap.
 */
function unretainedObservationData(
  observation: Observation,
  materializationError: string,
  refusal: string,
  index: number,
  spanSize: number,
): {
  error: string;
  notRetained: true;
  position: number;
  spanSize: number;
  objectKey?: string;
  title?: string;
} {
  const reason = safeDiagnosticText(` Not retained for retry: ${refusal}.`);
  const error = safeDiagnosticText(
    safeDiagnosticText(materializationError).slice(
      0,
      Math.max(0, SAFE_DIAGNOSTIC_TEXT_MAX - reason.length),
    ) + reason,
  );
  return {
    error,
    notRetained: true,
    position: index + 1,
    spanSize,
    ...lostObservationIdentity(observation),
  };
}

/**
 * The display-safe identity a loss row stores for the observation it lost
 * (002 `observation_history`): its `objectKey` and `title`, each only when it
 * is a string, control-normalized and capped. Source contracts type these as
 * strings, but a failing observation is the one most likely to break its
 * contract. The payload is never copied.
 */
function lostObservationIdentity(observation: Observation): {
  objectKey?: string;
  title?: string;
} {
  const { objectKey, title } = observation as {
    objectKey?: unknown;
    title?: unknown;
  };
  return {
    ...(typeof objectKey === 'string'
      ? { objectKey: safeDiagnosticText(objectKey) }
      : {}),
    ...(typeof title === 'string' ? { title: safeDiagnosticText(title) } : {}),
  };
}

/**
 * The durable outcome of an observation a debounce or rollup hold refused
 * (002 §4.7), recorded as loss (002 §2). `error` is the refusal's complete
 * outcome text, unchanged; `holdRefused` marks the row for diagnostics, and
 * the identity names which observation was lost. A refusal has no position in
 * a dispatched span, so none is recorded.
 */
function heldRefusalData(refusal: NotHeldObservation): {
  error: string;
  holdRefused: true;
  objectKey?: string;
  title?: string;
} {
  return {
    error: refusal.message,
    holdRefused: true,
    ...lostObservationIdentity(refusal.observation),
  };
}

/**
 * The durable outcome of a terminal retry an operator skipped (002 §2.7),
 * recorded as loss (002 §2). `error` is the retry's last error followed by
 * `Retry skipped after <n> failed attempts.`, with the operator's reason when
 * one was given; `skipped` marks the row for diagnostics, `retryId` names the
 * removed retry, and the identity names which observation was lost. It has no
 * span position, since the retry outlived the span that admitted it.
 *
 * The reason is already bounded ({@link MATERIALIZATION_RETRY_SKIP_REASON_MAX_LENGTH}),
 * so the skip note always fits the diagnostic cap in full; the last error
 * takes the rest and, when it does not fit, is shortened and ends in `…`.
 */
function skippedRetryObservationData(
  retry: MaterializationRetryRecord,
  reason: string | undefined,
): {
  error: string;
  skipped: true;
  retryId: string;
  objectKey?: string;
  title?: string;
} {
  const note = reason?.trim() ? `: ${reason.trim()}` : '';
  const suffix = safeDiagnosticText(
    ` Retry skipped after ${String(retry.attemptCount)} failed attempts${note}.`,
  );
  const lastError = safeDiagnosticText(
    retry.lastError ?? 'Materialization failed.',
  );
  const budget = SAFE_DIAGNOSTIC_TEXT_MAX - suffix.length;
  const error =
    (lastError.length <= budget
      ? lastError
      : `${lastError.slice(0, Math.max(0, budget - 1))}…`) + suffix;
  return {
    error,
    skipped: true,
    retryId: retry.id,
    ...lostObservationIdentity(retry.envelope.observation),
  };
}

/**
 * What the store keeps for one lost observation (002 §2), whatever the kind of
 * loss: the observation's raw `objectKey`, which is what supersedes the loss
 * (a later event for exactly this key), and the display-safe outcome row.
 * Only a string key counts; the display-safe copy in `observationData` is
 * never used for matching.
 */
function observationLossRecord(
  observation: Observation,
  observationData: Record<string, unknown> & { error: string },
): {
  objectKey: string | undefined;
  observationData: Record<string, unknown> & { error: string };
} {
  const { objectKey } = observation as { objectKey?: unknown };
  return {
    objectKey: typeof objectKey === 'string' ? objectKey : undefined,
    observationData,
  };
}

/** The CLI repairs for one terminal retry, as named in reports (005 `monitor retry`). */
function retryRepairCommands(
  monitorId: string,
  retryId: string,
  workspacePath: string | null,
): { rearm: string; skip: string } {
  // Always pin a known route: diagnostics can be consumed outside the
  // process/workspace that produced them, including a daemon response.
  const flags = workspacePath === null ? [] : ['--workspace', workspacePath];
  const ids = [monitorId, retryId];
  return {
    rearm: _monitorCommandLine(['retry', 'rearm'], flags, ids),
    skip: _monitorCommandLine(['retry', 'skip'], flags, ids),
  };
}

/**
 * The report for a terminal retry that keeps its monitor paused (002 §2.7):
 * which retry, why, and the two ways out.
 */
function terminalRetryMessage(
  monitorId: string,
  retry: MaterializationRetryRecord,
): string {
  const { rearm, skip } = retryRepairCommands(
    monitorId,
    retry.id,
    retry.workspacePath,
  );
  return retryDrainReport(
    retry.id,
    `stopped after ${String(retry.attemptCount)} failed attempts; newer input waits until it is re-armed or skipped. Retry it with \`${rearm}\`, or give it up as a recorded loss with \`${skip}\`. Last error: ${retry.lastError ?? 'unknown'}`,
  );
}

/**
 * Explain's reason for an outbox holding terminal work: how many retries
 * stopped, and the repairs for the oldest one, which pauses the monitor.
 */
function terminalRetriesReason(
  monitorId: string,
  summary: MaterializationRetrySummary,
  workspacePath: string,
): string {
  const head = `${String(summary.terminal)} observation(s) exhausted automatic materialization retries and require operator repair.`;
  const oldest = summary.records.find(({ status }) => status === 'terminal');
  if (!oldest) return head;
  const { rearm, skip } = retryRepairCommands(
    monitorId,
    oldest.id,
    workspacePath,
  );
  return withLastRetryError(
    `${head} Retry ${oldest.id} with \`${rearm}\`, or give it up as a recorded loss with \`${skip}\`.`,
    summary,
    'terminal',
  );
}

/**
 * Append the oldest `status` retry's last error to a retained-work reason
 * (005 §6 `monitor explain`), so Materialization states why its work is
 * retained. The error uses explain's display rule (002 §10.7).
 */
function withLastRetryError(
  reason: string,
  summary: MaterializationRetrySummary,
  status: MaterializationRetryDiagnostic['status'],
): string {
  const oldest = summary.records.find((record) => record.status === status);
  const error = displayObservationError(oldest?.lastError);
  return error ? `${reason} Last error: ${error}` : reason;
}

/** Kinds only a tick after the one that retained the work can write (002 §2.7). */
const LATER_TICK_HISTORY_KINDS: ReadonlySet<HistoryRowKind> = new Set([
  'retry-drain',
  'skipped-retry-loss',
  'released-work',
  'unrecognized',
]);

function isUnmarkedErrored(entry: ClassifiedHistoryRow | undefined): boolean {
  return entry?.kind === 'source-outcome' && entry.row.result === 'errored';
}

/**
 * The source failure, if any, of the tick that retained the monitor's work
 * (005 §6, "Which history rows each stage reads"). While retained work remains
 * no tick calls the source (002 §2.7), but the retaining tick may have: a held
 * flush retained on a failing source call records the source's `errored` row
 * after the flush's own rows (002 §2.6), and that failure must still fail the
 * Observation stage. Returns `undefined` when the retaining tick's newest row
 * is the span's own materialization failure (002 §2), which is no source call.
 *
 * Later ticks write only drain reports, skips and released work, so the
 * retaining tick's newest row is the first row of any other kind. When it is
 * an unmarked `errored` row, it is the span's own failure if:
 *
 * - its error is a retry's recorded last error: the span stores the failure
 *   both as that row and as the initial last error of the retry it queued; or
 * - otherwise, the oldest retry was attempted (replacing that last error) and the
 *   row is not directly preceded by another unmarked `errored` row, which is
 *   how 002 §2.6 orders the flush's failure and the source's.
 *
 * Only rows in the explained history window are read. A source failure whose
 * error, under the safe-text rule, equals a retry's last error reads as the
 * span's own failure, and so as the pause; 005 §6 lists this and the other
 * limits of reading these unmarked rows.
 */
function retainingTickSourceFailure(
  history: readonly ClassifiedHistoryRow[],
  summary: MaterializationRetrySummary,
): ObservationHistoryRecord | undefined {
  const [newest, older] = history.filter(
    ({ kind }) => !LATER_TICK_HISTORY_KINDS.has(kind),
  );
  if (!newest || !isUnmarkedErrored(newest)) return undefined;
  const error = newest.row.observationData['error'];
  const recorded = typeof error === 'string' ? safeDiagnosticText(error) : '';
  if (summary.records.some(({ lastError }) => lastError === recorded)) {
    return undefined;
  }
  // A span is only admitted into an empty outbox (002 §2.7), so the oldest
  // retry is its failing observation. Unattempted, it still holds the span's
  // failure; this row does not match it, so it is a source failure.
  if (summary.records[0]?.attemptCount === 0) return newest.row;
  return isUnmarkedErrored(older) ? newest.row : undefined;
}

/**
 * The Observation stage for the newest history row it reads (005 §6, "Which
 * history rows each stage reads"), when no retained work pauses the source.
 * Only a `source-outcome` row can report a failed source call; a loss or a
 * drain report says which stage owns it instead.
 */
function observationStage(subject: ClassifiedHistoryRow): MonitorExplainStage {
  const { row } = subject;
  switch (subject.kind) {
    case 'source-outcome':
      return sourceOutcomeStage(row);
    case 'released-work':
      return explainStage(
        'observation',
        'ok',
        'Held or retained work was materialized without new source input (observed 0).',
        row.observationData,
      );
    case 'admission-loss':
      return explainStage(
        'observation',
        'ok',
        'The source’s latest call returned observations the runtime could not keep; the Materialization stage reports the loss.',
        row.observationData,
      );
    case 'skipped-retry-loss':
      return explainStage(
        'observation',
        'ok',
        'No source outcome has been recorded since a terminal retry was skipped; the Materialization stage reports the loss, and the source is called again on the monitor’s next due tick.',
        row.observationData,
      );
    case 'retry-drain':
      return explainStage(
        'observation',
        'ok',
        'No source outcome has been recorded since the monitor’s retained work drained; the source is called again on the monitor’s next due tick.',
        row.observationData,
      );
    case 'unrecognized':
      return explainStage(
        'observation',
        'pending',
        'No recent observation history row records an outcome this version recognizes.',
      );
    default: {
      const unhandled: never = subject.kind;
      return unhandled;
    }
  }
}

/** The Observation stage for a source call's own outcome (005 §6, 002 §10.7). */
function sourceOutcomeStage(
  row: ObservationHistoryRecord,
): MonitorExplainStage {
  // A drained tick's `triggered` row keeps the source's own outcome (002 §15).
  const outcome = latestObservationOutcome(row);
  const exitCode = row.observationData['exitCode'];
  const exited =
    typeof exitCode === 'number' ? `exited ${String(exitCode)}` : undefined;
  switch (outcome) {
    case 'errored': {
      const error = displayObservationError(row.observationData['error']);
      return explainStage(
        'observation',
        'failure',
        error
          ? `Source observation failed: ${error}`
          : 'The most recent source observation errored.',
        row.observationData,
      );
    }
    case 'no-change':
      // A genuinely quiet tick is healthy, not a fault (issue #94): the watched
      // target simply hasn't changed. Render distinctly from a real failure.
      return explainStage(
        'observation',
        'healthy',
        exited
          ? `Source ran, ${exited}, no change. A nonzero exit with a result is compared like any other; run \`monitor test\` if you did not expect it.`
          : 'Source ran, observed 0 changes — your watched target genuinely hasn’t changed (not a bug).',
        row.observationData,
      );
    case 'no-files-matched':
      return explainStage(
        'observation',
        'failure',
        'The source ran but matched zero files; check the monitor globs and cwd.',
        row.observationData,
      );
    case 'rebaselined':
      // The source advanced its baseline without computing a delta (e.g. a
      // force-pushed/gc'd ref). No change was emitted, which is healthy — not a
      // fault (issue #94).
      return explainStage(
        'observation',
        'healthy',
        'Source rebaselined and emitted no change — your watched target is being tracked, nothing to report (not a bug).',
        row.observationData,
      );
    case 'triggered':
    case 'suppressed':
      return explainStage(
        'observation',
        'ok',
        `The latest observation outcome was ${outcome}${exited ? ` (command ${exited})` : ''}.`,
        row.observationData,
      );
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}

/** A retry's operator-safe metadata: never its envelope or payload. */
function retryDiagnostic(
  retry: MaterializationRetryRecord,
): MaterializationRetryDiagnostic {
  return {
    id: retry.id,
    status: retry.status,
    attemptCount: retry.attemptCount,
    nextAttemptAt: retry.nextAttemptAt,
    lastError:
      retry.lastError === null ? null : safeDiagnosticText(retry.lastError),
    createdAt: retry.createdAt,
    updatedAt: retry.updatedAt,
  };
}

/**
 * Hold refusals placed among the envelopes admission keeps (002 §2, §2.8).
 * Dispatch counts each refusal's `emittedBefore` in the full dispatched list;
 * once the ownership filter drops retired verify artifacts, a refusal belongs
 * after the kept envelopes that preceded it there, and before the rest.
 * `kept` must be `dispatched` filtered in order. The result stays
 * non-decreasing, as `admitSpan` requires.
 */
function refusalsAmongKept(
  refusals: readonly NotHeldObservation[],
  dispatched: readonly StoredObservationEnvelope[],
  kept: readonly StoredObservationEnvelope[],
): readonly NotHeldObservation[] {
  if (kept.length === dispatched.length) return refusals;
  // keptBefore[i]: how many of dispatched[0..i) survived the filter.
  const keptBefore = [0];
  let next = 0;
  for (const envelope of dispatched) {
    if (kept[next] === envelope) next += 1;
    keptBefore.push(next);
  }
  return refusals.map((refusal) => ({
    ...refusal,
    emittedBefore:
      keptBefore[Math.min(refusal.emittedBefore, dispatched.length)] ?? next,
  }));
}

/** Report how many failures were queued or recorded errored, preserving the first error. */
function summarizeMaterializationFailures(
  failures: MaterializationFailure[],
): string {
  const first = failures[0]?.message ?? 'Unknown materialization failure.';
  if (failures.length === 1) return first;
  const retained = failures.filter((failure) => failure.retained).length;
  const unretained = failures.length - retained;
  const outcomes = [
    ...(retained > 0
      ? [
          `${String(retained)} observations were queued for materialization retry`,
        ]
      : []),
    ...(unretained > 0
      ? [
          `${String(unretained)} observations could not be retained and were recorded errored`,
        ]
      : []),
  ];
  return `${outcomes.join('; ')}. First error: ${first}`;
}

/**
 * How often a watcher held behind a terminal retry rechecks its outbox. A
 * terminal retry is never attempted automatically; the recheck only notices
 * that it was re-armed (or otherwise cleared) from another connection.
 */
const TERMINAL_RETRY_RECHECK_MS = 60_000;
const WATCH_DEFINITION_RECHECK_INITIAL_MS = 250;
const WATCH_DEFINITION_RECHECK_MAX_MS = 30_000;

/**
 * Why retained work still blocks newer source input after a drain attempt
 * (002 §2.7): an attempt failed this time, the oldest retry is terminal and
 * waits for an operator re-arm, or it is backing off until `nextAttemptAt`.
 */
type RetryDrainBlock =
  | { kind: 'failed'; message: string }
  | { kind: 'terminal'; message: string }
  | { kind: 'backoff'; nextAttemptAt: Date };

/** The outcome of draining one monitor's retry outbox oldest-first. */
interface RetryDrainResult {
  /** At least one retry was attempted, successfully or not. */
  attempted: boolean;
  /** Events completed from the outbox, in admission order. */
  emittedEventIds: string[];
  /** Present while retained work remains; the source must not be asked for more. */
  blocked?: RetryDrainBlock;
}

/** Resolve after `ms`, or as soon as `signal` aborts. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Decides, inside one admission transaction, whether a failed observation can
 * be retained together with its whole ordered suffix (002 §2). A suffix is
 * retainable only when every envelope in it is inside the retry outbox's
 * plain-data domain and all of it fits the monitor's remaining outbox room.
 * Retaining part of a suffix is never an option: a later sibling would then
 * materialize ahead of an older queued observation of the same span.
 *
 * Each envelope is validated at most once and the outbox room is read once
 * per span, so a span with many failures stays linear. Nothing is enqueued
 * between decisions, because admission enqueues the one retained suffix only
 * after its loop ends.
 */
class SuffixRetention {
  /** First index whose suffix data has been computed; later indices reuse it. */
  private start: number | undefined;
  /** Serialized byte count of envelope `i`, or why it is outside the retry domain. */
  private readonly sizes: (number | string)[] = [];
  /** Total bytes of envelopes `i..end`, valid for `i >= start`. */
  private readonly suffixBytes: number[] = [];
  /** Nearest index `>= i` whose envelope is outside the retry domain. */
  private readonly firstInvalid: (number | undefined)[] = [];
  private remaining: { records: number; bytes: number } | undefined;

  constructor(
    private readonly store: RuntimeStore,
    private readonly monitorId: string,
    private readonly workspacePath: string,
    private readonly emitted: StoredObservationEnvelope[],
  ) {}

  /** `undefined` when `emitted[index..]` can be retained; otherwise why it cannot. */
  refusal(index: number): string | undefined {
    this.prepare(index);
    const invalid = this.firstInvalid[index];
    if (invalid !== undefined) {
      const reason = String(this.sizes[invalid]);
      return invalid === index
        ? `its envelope is not serializable for the retry outbox (${reason})`
        : `a later observation in its ordered suffix is not serializable for the retry outbox (${reason})`;
    }
    const remaining = this.remaining ?? { records: 0, bytes: 0 };
    const records = this.emitted.length - index;
    const bytes = this.suffixBytes[index] ?? 0;
    if (records > remaining.records || bytes > remaining.bytes) {
      return (
        `the retry outbox capacity is exhausted: its ordered suffix needs ${String(records)} records ` +
        `(${String(bytes)} bytes) but ${String(remaining.records)} records ` +
        `(${String(remaining.bytes)} bytes) remain for this monitor`
      );
    }
    return undefined;
  }

  private prepare(index: number): void {
    if (this.start !== undefined && index >= this.start) return;
    const end = this.emitted.length;
    const from = this.start ?? end;
    for (let i = index; i < from; i += 1) {
      const envelope = this.emitted[i];
      if (envelope === undefined) continue;
      try {
        this.sizes[i] = Buffer.byteLength(
          serializeRetryEnvelope(envelope),
          'utf8',
        );
      } catch (error) {
        this.sizes[i] = errorMessage(error);
      }
    }
    for (let i = from - 1; i >= index; i -= 1) {
      const size = this.sizes[i];
      const next = i + 1 < end ? (this.suffixBytes[i + 1] ?? 0) : 0;
      this.suffixBytes[i] = (typeof size === 'number' ? size : 0) + next;
      this.firstInvalid[i] =
        typeof size === 'string'
          ? i
          : i + 1 < end
            ? this.firstInvalid[i + 1]
            : undefined;
    }
    this.start = index;
    this.remaining ??= this.store.materializationRetryCapacity(
      this.monitorId,
      this.workspacePath,
    );
  }
}

/**
 * The pure decision a delivery makes (issue #300): the rendered {@link
 * DeliveryClaim} plus the candidate rows a commit must mark claimed. Produced by
 * `decideDelivery` WITHOUT touching the store, so it can back either an
 * immediate `claimDelivery` (decide → apply) or a deferred `reserveDelivery`
 * (decide → lease → …push… → commit applies). The decision carries the deltas
 * it rendered, so the commit persists exactly those even if another claim moved
 * the recipient's cursor in between.
 */
interface DeliveryDecision {
  sessionId: string;
  /** Rows represented by concrete endpoints or selected reminder batches, including net intermediates. */
  candidates: MonitorEventRecord[];
  /** The delta rendered for each concrete event; empty for a reminder. */
  renderedDiffs: ReadonlyMap<string, string | null>;
  /** True for the post-compact recap branch (commit also advances the recap cursor). */
  isRecap: boolean;
  claim: DeliveryClaim;
}

/**
 * Host-provided access to authored paths. A daemon can isolate filesystem work
 * without moving the host-neutral runtime or its durable state into a child.
 * @public
 */
export interface MonitorFileAccess {
  scan(monitorsDir: string, workspacePath: string): Promise<ScanResult>;
  parse(filePath: string, workspacePath: string): Promise<ParseOutcome>;
  stat(
    filePath: string,
    workspacePath: string,
  ): Promise<'directory' | 'absent' | 'other'>;
}

type SourceAttempt<T> =
  | { now: Date; schedule: PollingDecision }
  | { now: Date; result: Promise<T> }
  | { retryAfterRevision: symbol | undefined }
  | undefined;

type DefinitionRead = ParseOutcome | undefined | typeof SUPERSEDED_DEFINITION;
const SUPERSEDED_DEFINITION = Symbol(
  'definition authority changed during read',
);

function localMonitorStat(filePath: string): 'directory' | 'absent' | 'other' {
  try {
    return statSync(filePath).isDirectory() ? 'directory' : 'other';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'other';
  }
}

export class AgentMonitorRuntime {
  private readonly admission = sourceAdmissionFor(this);
  /** Sessions whose hook-state failure has been reported, by failure kind. */
  private readonly hookStateFailures = new Map<string, string>();
  private readonly monitorFiles: MonitorFileAccess | undefined;
  private readonly watchControllers = new Map<
    AbortController,
    AdmissionScope & {
      filePath: string;
      targetKey?: string;
      identity: AdmissionIdentity;
    }
  >();

  /** Inactivity bound for sessions of unverifiable liveness (002 §6.2). */
  private readonly sessionDormancyMs: number;

  /** Host-process liveness policy (002 §6.3). */
  private readonly verifiedHostSurfaces: ReadonlySet<string>;
  private readonly readHostProcess: HostAncestryReader;
  private readonly suspensionRetentionMs: number;

  /**
   * In-memory reservations for the reserve → commit/release surfacing protocol
   * (006 §4, issue #300). Daemon-local by design — both transports drive the one
   * runtime, and a lost lease safely returns its rows to the hook path.
   */
  private readonly reservations: DeliveryReservationRegistry;

  /** Clock for delivery eligibility; reservation leases continue to use wall time. */
  private readonly deliveryDecisionNow: () => Date;

  constructor(
    private readonly store: RuntimeStore,
    private readonly registry: SourceRegistry,
    private readonly adapters: AgentRuntimeAdapter[] = [claudeCodeAdapter],
    /**
     * The optional **Interpret adapter** (G14, 002 §1.1.8). When present, a
     * `payload.form: prose` monitor's per-recipient delta is read by the user's
     * own AI tool to produce a cheap digest + agentic significance gate. When
     * absent, Interpret never runs (fully backward compatible) and `prose`
     * deliveries carry the deterministic `rendered` artifact. The runtime core
     * never embeds the tool's command string — the host-specific invocation lives
     * behind this adapter (002 §11.1, 006 §2.1, AP3).
     */
    private readonly interpretAdapter?: InterpretAdapter,
    /**
     * Optional runtime tuning. `sessionDormancyMs` overrides the inactivity
     * threshold for sessions of unverifiable liveness (002 §6.2).
     * `hostLiveness` sets the host-process liveness
     * policy (002 §6.3) — tests inject the verified surfaces and a fake process
     * table to exercise suspension deterministically.
     * `deliveryReservationTtlMs` overrides the uncommitted-reservation lifetime
     * (006 §4, issue #300) — used by tests to exercise lease expiry
     * deterministically.
     */
    options: {
      sessionDormancyMs?: number;
      hostLiveness?: HostLivenessOptions;
      deliveryReservationTtlMs?: number;
      /** Supplies delivery eligibility time for previews, diagnosis and claims. */
      deliveryDecisionNow?: () => Date;
      /** Provides isolated filesystem access for hosted runtime operations. */
      monitorFiles?: MonitorFileAccess;
    } = {},
  ) {
    this.monitorFiles = options.monitorFiles;
    this.sessionDormancyMs =
      options.sessionDormancyMs ?? DEFAULT_SESSION_DORMANCY_MS;
    this.verifiedHostSurfaces =
      options.hostLiveness?.verifiedSurfaces ?? VERIFIED_CLAUDE_HOST_SURFACES;
    this.readHostProcess =
      options.hostLiveness?.readProcess ?? readHostAncestryEntry;
    this.suspensionRetentionMs =
      options.hostLiveness?.suspensionRetentionMs ??
      DEFAULT_SUSPENSION_RETENTION_MS;
    this.reservations = new DeliveryReservationRegistry(
      options.deliveryReservationTtlMs,
    );
    this.deliveryDecisionNow =
      options.deliveryDecisionNow ?? (() => new Date());
  }

  /**
   * Close the workspace database. Settle this runtime's ticks, watchers and
   * requests first: any later call that reads or writes the store throws. A
   * process that hosts several workspaces uses this to let one go. Repeated
   * calls do nothing.
   */
  close(): void {
    storeWriter(this.store).close();
  }

  adapter(name: string): AgentRuntimeAdapter {
    const adapter = this.adapters.find((candidate) => candidate.name === name);
    if (!adapter) {
      throw new Error(`Unknown adapter: ${name}`);
    }
    return adapter;
  }

  openSession(input: OpenSessionInput): AgentSessionRecord {
    const session = this.store.openSession(input);
    this.refreshHookStateAfterCommit(session.id);
    return session;
  }

  /**
   * End a session explicitly (002 §6.1). `endedAt` is the host's end time: an
   * end older than the session's latest registration changes nothing, and an
   * ended session is reopened only by a later registration.
   */
  closeSession(
    sessionId: string,
    now = new Date(),
    endedAt?: Date,
  ): AgentSessionRecord {
    return this.retireSession(sessionId, now, { endedAt });
  }

  private retireSession(
    sessionId: string,
    now: Date,
    end: { endedAt: Date | undefined } | 'expired' | undefined,
    stillDue?: () => boolean,
  ): AgentSessionRecord {
    // Commit owner liveness, declaration retirement and accepted-work accounting
    // together. Failure leaves the owner and every held envelope recoverable.
    const retired = runRuntimeTransaction(this.store, () => {
      const ephemerals = this.store.listEphemeralMonitorsForSession(sessionId);
      let session: AgentSessionRecord;
      // A sweep's list of due sessions can predate a resume or activity on
      // another connection, which wins: its watches and held work stay.
      if (stillDue && !stillDue()) {
        session = this.store.getSessionById(sessionId);
        return { session, ephemerals, applied: false };
      }
      if (typeof end === 'object') {
        const result = this.store.endSession(sessionId, end.endedAt);
        // A stale end leaves the newer registration and its watches alone.
        if (!result.ended)
          return { session: result.session, ephemerals, applied: false };
        session = result.session;
      } else {
        session = this.store.closeSession(sessionId, {
          expired: end === 'expired',
        });
      }
      for (const record of ephemerals) {
        this.discardRetiringNotifyWork(
          record.id,
          'discarded-on-retirement',
          now,
        );
      }
      this.store.reapEphemeralMonitorsForSession(sessionId);
      return { session, ephemerals, applied: true };
    });
    const { session, ephemerals, applied } = retired;
    if (!applied) return session;
    // An ended owner no longer needs verify's proof delivery: its registered
    // artifacts gain cleanup authority now (002 §2.8, issue #562). A crash
    // between the close above and this record is repaired by the next tick's
    // reconciliation, and the exact-key filter already treats a dormant owner
    // as ended in the meantime.
    for (const artifact of this.store.verifyArtifactsAwaitingCleanupForOwner(
      sessionId,
    )) {
      this.applyVerifyArtifactCleanup(artifact.runId, 'owner-inactive', now);
    }
    // Reap the session's ephemeral monitors (007 §4.4): a session that ends or
    // goes dormant MUST release its session-scoped watches immediately — they
    // must not outlive the session, leak into another session, or resurrect
    // after a daemon restart. Reaping retains their already-materialized events
    // (the session record goes dormant, not deleted) so a late delivery is never
    // silently dropped (007 §4.4 default retention, PP1).
    for (const record of ephemerals) this.retirePollAdmissions(record.id);
    this.refreshHookStateAfterCommit(session.id);
    return session;
  }

  /**
   * Declare an ephemeral (agent-declared, session-scoped) monitor (007 §4.2):
   * "tell me when _X_, and remind me of _this instruction_ when it does." The
   * declaration binds to the resolved AgentMon session, is validated by the
   * **same** {@link validateScope} path as `agentmonitors validate` (so an
   * ephemeral monitor cannot express a config a persistent one could not), is
   * assigned a namespaced runtime identity (007 §4.3), and is persisted durably
   * so it survives a daemon restart while the session lives (007 §4.4). The
   * declaration performs **no** watching: it registers intent and returns; the
   * daemon does all subsequent observation on the normal tick (PP9, 007 §4.5).
   *
   * @throws if the bound session is unknown or not active (an unbindable
   *   declaration is rejected, never silently made global — 007 §4.2), the source
   *   is unknown, or the scope/urgency is invalid.
   */
  declareEphemeralMonitor(
    input: DeclareEphemeralMonitorInput,
  ): EphemeralMonitorRecord {
    // 1. Resolve + validate the binding session (007 §4.2).
    const session = this.store.findSessionById(input.sessionId);
    if (!session) {
      throw new Error(
        `Cannot declare an ephemeral monitor: session "${input.sessionId}" was not found. ` +
          'A declaration must bind to a live AgentMon session (007 §4.2).',
      );
    }
    if (session.status !== 'active') {
      throw new Error(
        `Cannot declare an ephemeral monitor: session "${input.sessionId}" is ${session.status}. ` +
          'A declaration must bind to an active session (007 §4.2).',
      );
    }
    // An ephemeral monitor's events project into the declaring session ONLY, and
    // projection is filtered to LEAD sessions (007 §4.6 / 002 §6). A monitor bound
    // to a subagent session would therefore observe forever but never deliver a
    // single event — a silently-dead watch. Reject it at declaration time rather
    // than register something that can never fire.
    if (session.role !== 'lead') {
      throw new Error(
        `Cannot declare an ephemeral monitor: session "${input.sessionId}" is a ${session.role} session. ` +
          'Ephemeral-monitor events project into lead sessions only (007 §4.6), so a ' +
          'non-lead binding would never deliver — declare from the lead session.',
      );
    }

    // 2. Validate the source name + scope via the SAME `validateScope` path as
    //    `agentmonitors validate` (007 §4.2, AP4/BP3). `validateWatchScope`
    //    (schema check + the shared BP3 change-detection.collection friendly
    //    error) is the exact path `agentmonitors validate` uses, so an invalid
    //    scope is rejected with the IDENTICAL diagnosis (005 §14.4).
    const source = this.registry.get(input.source);
    if (!source) {
      throw new Error(
        `Unknown source "${input.source}". Available sources: ${this.registry
          .names()
          .join(', ')}`,
      );
    }
    const scopeErrors = validateWatchScope(
      input.scope,
      source.scopeSchema,
      source.name,
    );
    if (scopeErrors.length > 0) {
      throw new Error(
        // The caller supplied a `scope`, not a `watch:` block.
        `Invalid scope for source "${input.source}": ${scopeErrors
          .map((message) => message.replace(/^watch(?=[.:])/, 'scope'))
          .join('; ')}`,
      );
    }

    // 3. Parse the urgency band + confirm the whole declaration through the SAME
    //    frontmatter schema a persistent monitor uses, so an ephemeral monitor's
    //    frontmatter is byte-identical in shape to a file-authored one (AP7).
    //    Spread the scope FIRST so the real source name always wins `type` — a
    //    scope key literally named `type` must never override the resolved source
    //    (no bundled scopeSchema sets additionalProperties:false, so such a key
    //    parses), which would desync the monitor from its source and starve it.
    const parsed = monitorFrontmatterSchema.safeParse({
      watch: { ...input.scope, type: input.source },
      urgency: input.urgency ?? 'normal',
    });
    if (!parsed.success) {
      throw new Error(
        `Invalid ephemeral monitor declaration: ${parsed.error.issues
          .map((issue) => issue.message)
          .join('; ')}`,
      );
    }

    // 3b. Reject a whitespace-only `displayName` (issue #449 review): it is an
    //     ephemeral monitor's ONLY naming affordance (no frontmatter file), and it
    //     flows into `frontmatter.name` on every tick reconstruction
    //     (`ephemeralRecordToMonitor` below). A present-but-blank name would
    //     silently win over the source title there (002 §5.4's precedence) and
    //     durably headline every delivered event with whitespace. Mirrors the
    //     same rejection `monitorFrontmatterSchema`'s `name` field applies to a
    //     persistent monitor's frontmatter.
    if (input.displayName?.trim() === '') {
      throw new Error(
        'Invalid ephemeral monitor declaration: --display-name must contain ' +
          'non-whitespace characters when present.',
      );
    }

    // 4. Assign the namespaced runtime identity (007 §4.3) and persist.
    const id = `${EPHEMERAL_MONITOR_ID_PREFIX}${session.id}/${ulid()}`;
    const record = this.store.insertEphemeralMonitor({
      id,
      sessionId: session.id,
      workspacePath: session.workspacePath ?? null,
      sourceName: input.source,
      scope: input.scope,
      urgency: parsed.data.urgency,
      urgencyMax: parsed.data.urgencyMax,
      instruction: input.instruction ?? '',
      ...(input.displayName ? { displayName: input.displayName } : {}),
    });
    // Declaring a watch is session activity: it resets the inactivity clock of
    // a session whose liveness cannot be verified (002 §6.2).
    this.store.touchSession(session.id);
    return record;
  }

  /** List the active ephemeral monitors declared by a session (007 §4, `watch list`). */
  listEphemeralMonitors(sessionId: string): EphemeralMonitorRecord[] {
    return this.store.listEphemeralMonitorsForSession(sessionId);
  }

  /**
   * Cancel an ephemeral monitor (007 §4.4, `watch cancel`), reaping it
   * immediately. The `sessionId` MUST own the monitor — a session can only
   * cancel its own watches (session isolation) — so a cancel targeting another
   * session's id, or an unknown id, is rejected.
   *
   * @returns the reaped record.
   */
  cancelEphemeralMonitor(
    sessionId: string,
    ephemeralId: string,
  ): EphemeralMonitorRecord {
    const record = this.store.findEphemeralMonitorById(ephemeralId);
    if (record?.sessionId !== sessionId) {
      throw new Error(
        `Ephemeral monitor "${ephemeralId}" was not found for session "${sessionId}".`,
      );
    }
    runRuntimeTransaction(this.store, () => {
      this.discardRetiringNotifyWork(
        ephemeralId,
        'discarded-on-cancel',
        new Date(),
      );
      this.store.reapEphemeralMonitor(ephemeralId);
    });
    this.retirePollAdmissions(ephemeralId);
    return this.store.getEphemeralMonitorById(ephemeralId);
  }

  /**
   * Replace accepted holds with a terminal receipt inside the caller's retirement
   * transaction. Global owners can accumulate work on several workspace routes;
   * each route accounts for its own observations. Repeated retirement preserves
   * the original receipt, and materialized events and source baselines are retained.
   */
  private discardRetiringNotifyWork(
    monitorId: string,
    disposition: HeldNotifyDisposition['disposition'],
    now: Date,
  ): void {
    for (const workspacePath of monitorStateRoutes(this.store, monitorId)) {
      const state = this.store.getMonitorState(monitorId, workspacePath);
      const { pendingDebounce, pendingRollup, ...notifyState } =
        state.notifyState;
      const held = [
        ...(pendingDebounce?.observations ?? []),
        ...(pendingRollup?.observations ?? []),
      ];
      if (held.length === 0) continue;
      // A receipt accounts only for holds whose captured route and pacing can
      // be verified. Preserve incomplete captures for diagnosis and recovery.
      try {
        for (const envelope of held) {
          validateCapturedNotifyEnvelope(envelope, monitorId);
          notifyPolicyKey(envelope.monitor);
        }
      } catch {
        throw new InvalidNotifyStateError(
          monitorId,
          workspacePath,
          'held observation has incomplete captured semantics',
        );
      }
      this.store.setMonitorState(monitorId, workspacePath, {
        ...state,
        notifyState: {
          ...notifyState,
          disposition: {
            monitorId,
            disposition,
            recordedAt: now.toISOString(),
            observations: held.length,
          },
        },
      });
    }
  }

  /**
   * Rebuild the pipeline-facing {@link MonitorDefinition} from a durable
   * ephemeral declaration (007 §4.6). Reconstructed on every tick (and after a
   * daemon restart) so an ephemeral monitor flows the identical pipeline as a
   * persistent one (AP7). The urgency band is restored to its `lo..hi` string
   * form so the frontmatter schema reproduces the same flattened
   * `{ urgency, urgencyMax }`. `filePath` is empty — an ephemeral monitor has no
   * file — which is never used on the tick path (the id is its identity).
   */
  private ephemeralRecordToMonitor(
    record: EphemeralMonitorRecord,
  ): MonitorDefinition {
    const urgencyBand =
      record.urgency === record.urgencyMax
        ? record.urgency
        : `${record.urgency}..${record.urgencyMax}`;
    // Spread the persisted scope FIRST so `record.sourceName` always wins `type`:
    // a persisted scope key named `type` must never override the source name the
    // monitor is keyed and scheduled by (identity/scheduling stay consistent with
    // `record.sourceName`). Mirrors the same guard at declaration time.
    const frontmatter = storedFrontmatterSchema.parse({
      watch: { ...record.scope, type: record.sourceName },
      urgency: urgencyBand,
      // An explicit `--display-name` IS the authored name for an ephemeral
      // monitor — its only naming affordance, since it has no frontmatter file.
      // It must reach `frontmatter.name` (not just `displayName`) so the event
      // title rule (002 §5.4) treats ephemeral and persistent monitors
      // identically (007 §4.6). Absent, `name` stays unset and the source title
      // remains the fallback, exactly as for a nameless persistent monitor.
      ...(record.displayName ? { name: record.displayName } : {}),
    });
    return {
      id: record.id,
      displayName: record.displayName ?? record.id,
      frontmatter,
      instructions: record.instruction,
      filePath: '',
    };
  }

  /**
   * Session liveness sweep (002 §6.2–§6.3), run before monitors are evaluated
   * on a tick.
   *
   * 1. A suspension that has reached its fixed expiry is retired.
   * 2. A session whose liveness cannot be verified (no verified surface with
   *    host pid evidence) goes dormant after {@link sessionDormancyMs} without
   *    activity, the bound on a host that vanished without an explicit close.
   * 3. An `active` session on a verified surface is never retired for
   *    inactivity. It is suspended when its recorded process is gone: its
   *    ephemeral monitors stop observing but keep their durable state and
   *    accepted work. An unreadable process table changes nothing.
   *
   * Both retirements share the explicit close's path (ephemeral monitors
   * reaped, accepted notify work recorded `discarded-on-retirement`).
   * Returns the owners whose retirement rolled back on malformed notify state.
   */
  private async sweepSessionLiveness(
    now: Date,
    workspacePath: string,
  ): Promise<Map<string, InvalidNotifyStateError>> {
    const blockedOwners = new Map<string, InvalidNotifyStateError>();
    const expired = () =>
      this.store.expiredSuspendedSessions(workspacePath, now);
    const dormant = () => this.sessionsDueForDormancy(now, workspacePath);
    const listed = [expired, dormant].flatMap((due) =>
      due().map((session) => ({ session, due })),
    );
    for (const { session, due } of listed) {
      // Re-run the predicate that listed the session inside the retirement
      // transaction: a resume or activity since then keeps it.
      const stillDue = () => due().some(({ id }) => id === session.id);
      // Only an explicit close records an end, so a later resume or activity
      // can still revive a session retired here.
      try {
        this.retireSession(
          session.id,
          now,
          due === expired ? 'expired' : undefined,
          stillDue,
        );
      } catch (error) {
        if (!(error instanceof InvalidNotifyStateError)) throw error;
        // The close transaction rolled back for this owner. Its watches stay
        // unevaluated on this tick while independent owners can retire.
        blockedOwners.set(session.id, error);
      }
    }
    for (const session of this.store.activeSessionsWithHostProcess(
      workspacePath,
    )) {
      const host = session.hostProcess;
      if (host?.kind !== 'identified' || !this.hasVerifiableHost(session)) {
        continue;
      }
      if (!(await this.hostProcessIsGone(host))) continue;
      this.suspendSession(session.id, host, now);
    }
    return blockedOwners;
  }

  /** Whether this session's host can be checked by process (002 §6.3). */
  private hasVerifiableHost(session: AgentSessionRecord): boolean {
    const host = session.hostProcess;
    return (
      host?.kind === 'identified' &&
      host.surface !== undefined &&
      this.verifiedHostSurfaces.has(host.surface)
    );
  }

  /**
   * The unverifiable sessions the inactivity bound retires (002 §6.2),
   * including the recent-declaration exemption, without closing them.
   */
  private sessionsDueForDormancy(
    now: Date,
    workspacePath: string,
  ): AgentSessionRecord[] {
    return this.store
      .staleActiveSessions(
        workspacePath,
        new Date(now.getTime() - this.sessionDormancyMs),
      )
      .filter((session) => !this.hasVerifiableHost(session));
  }

  /** Whether the recorded process is gone; an unreadable table is not "gone". */
  private async hostProcessIsGone(host: {
    readonly pid: number;
    readonly startTime: string;
  }): Promise<boolean> {
    let lookup: Awaited<ReturnType<HostAncestryReader>>;
    try {
      lookup = await this.readHostProcess(host.pid);
    } catch {
      return false;
    }
    if (lookup.status === 'unreadable') return false;
    if (lookup.status === 'absent') return true;
    return lookup.entry.startTime !== host.startTime;
  }

  /**
   * Suspend a session whose host process is gone (002 §6.3). The ephemeral
   * monitors stay `active` declarations that no tick evaluates while the owner
   * is suspended; nothing durable is dropped. Their in-flight polls are
   * retired so a late result cannot be admitted for a paused watch. Returns
   * whether the session was suspended (a concurrent resume wins).
   */
  private suspendSession(
    sessionId: string,
    judged: { readonly pid: number; readonly startTime: string },
    now: Date,
  ): boolean {
    const suspended = this.store.suspendSession(
      sessionId,
      judged,
      now,
      new Date(now.getTime() + this.suspensionRetentionMs),
    );
    if (!suspended) return false;
    for (const record of this.store.listEphemeralMonitorsForSession(
      sessionId,
    )) {
      this.retirePollAdmissions(record.id);
    }
    this.refreshHookStateAfterCommit(sessionId);
    return true;
  }

  /**
   * Register durable, exact ownership of a verify scratch artifact before the
   * run creates it (002 §2.8, issue #562). While the owner session is active
   * and has not requested cleanup, the artifact's events flow normally, which
   * is verify's proof delivery. Cleanup authority later takes effect through
   * {@link requestVerifyArtifactCleanup}, the owner's close, or stale-owner
   * reaping, and then lasts without expiry.
   *
   * Only a verify scratch key (`…/agentmonitors-verify-<runId><ext>`) whose
   * token equals `runId` is accepted: a real watched path can never acquire
   * by-key cleanup authority, and each key belongs to exactly one run.
   * Idempotent per run, including across restarts.
   *
   * @throws for a non-scratch key, a key carrying another run's token, a run
   *   or key already registered differently, or an owner session that is
   *   missing, not active, or in another workspace.
   */
  registerVerifyArtifact(
    input: RegisterVerifyArtifactInput,
  ): VerifyArtifactRecord {
    const keyRunId = verifyScratchRunId(input.objectKey);
    if (keyRunId === undefined) {
      throw new Error(
        `registerVerifyArtifact refuses "${input.objectKey}": only a verify scratch path (agentmonitors-verify-<token>) can be owned; a real watched path keeps its exact event-id cleanup.`,
      );
    }
    if (keyRunId !== input.runId) {
      throw new Error(
        `registerVerifyArtifact refuses "${input.objectKey}": the key does not carry the run identity "${input.runId}".`,
      );
    }
    return this.store.registerVerifyArtifact({
      runId: input.runId,
      ownerSessionId: input.ownerSessionId,
      workspacePath: input.workspacePath,
      monitorId: input.monitorId,
      objectKey: input.objectKey,
      registeredAt: input.now ?? new Date(),
    });
  }

  /**
   * The owner's explicit cleanup request after its proof (002 §2.8, issue
   * #562): record cleanup authority for the run's artifact and retract every
   * event already materialized for that exact key in its monitor and
   * workspace. From then on the key is filtered at the incoming-observation
   * and held-emission boundaries. Idempotent: a retry keeps the first request
   * time and cause.
   *
   * @throws when `runId` never registered an artifact.
   */
  requestVerifyArtifactCleanup(input: {
    runId: string;
    now?: Date;
  }): VerifyArtifactCleanupResult {
    if (!this.store.getVerifyArtifact(input.runId)) {
      throw new Error(
        `Verify run "${input.runId}" is not registered; only a registered artifact has cleanup authority.`,
      );
    }
    return this.applyVerifyArtifactCleanup(
      input.runId,
      'owner-request',
      input.now ?? new Date(),
    );
  }

  /**
   * Record cleanup authority and retract the exact key's materialized events
   * in one owned writer transaction, then refresh the affected sessions. A
   * crash before commit leaves neither; a retry repeats both safely.
   */
  private applyVerifyArtifactCleanup(
    runId: string,
    cause: VerifyArtifactCleanupCause,
    now: Date,
  ): VerifyArtifactCleanupResult {
    const result = withStoreWriter(this.store, () => {
      const { artifact } = this.store.recordVerifyArtifactCleanup(
        runId,
        cause,
        now,
      );
      const retracted = this.store.retractObjectEventsByKey({
        monitorId: artifact.monitorId,
        objectKey: artifact.objectKey,
        workspacePath: artifact.workspacePath,
      });
      return { artifact, ...retracted };
    });
    for (const sessionId of result.affectedSessionIds) {
      this.refreshHookStateAfterCommit(sessionId);
    }
    return {
      artifact: result.artifact,
      retractedEventCount: result.removedEventIds.length,
    };
  }

  /**
   * Give cleanup authority to registered artifacts whose owner session is
   * missing or no longer active but has no recorded cleanup yet: a run killed
   * before its own request, or a crash between an owner's close and this
   * record. The exact-key filter already treats such an owner as ended; this
   * makes that durable and retracts anything materialized during the proof.
   */
  private reconcileVerifyArtifacts(now: Date, workspacePath: string): void {
    for (const artifact of this.store.verifyArtifactsAwaitingCleanup(
      workspacePath,
    )) {
      this.applyVerifyArtifactCleanup(artifact.runId, 'owner-inactive', now);
    }
  }

  /**
   * Drop items for a verify artifact whose cleanup authority is in effect —
   * the exact registered key in this monitor and workspace only (002 §2.8,
   * issue #562). Applied at the incoming-observation boundary (before notify
   * dispatch) and the held-emission boundary (before materialization), so
   * neither a fresh nor a held observation of the artifact reaches a later
   * session. Every other item, including siblings in the same batch, is kept
   * in order. Non-scratch keys skip the lookup: they are never verify artifacts, whatever the store holds.
   */
  private withoutRetiredVerifyArtifacts<T>(
    monitorId: string,
    workspacePath: string,
    items: readonly T[],
    objectKeyOf: (item: T) => string | undefined,
  ): T[] {
    return items.filter((item) => {
      const objectKey = objectKeyOf(item);
      return (
        objectKey === undefined ||
        !isVerifyScratchObjectKey(objectKey) ||
        !this.store.isVerifyArtifactCleanupEffective({
          workspacePath,
          monitorId,
          objectKey,
        })
      );
    });
  }

  /**
   * Every retained verify artifact ownership record (002 §2.8, issue #562),
   * optionally for one workspace. Records are never removed.
   */
  listVerifyArtifacts(workspacePath?: string): VerifyArtifactRecord[] {
    return this.store.listVerifyArtifacts(workspacePath);
  }

  listSessions(): AgentSessionRecord[] {
    return this.store.listSessions();
  }

  /**
   * Record the endpoint verified for an active lead in the observed workspace.
   * A verification result must not reopen a closed or moved session or refresh its liveness.
   */
  setSessionTransportBinding(
    sessionId: string,
    workspacePath: string,
    binding: AgentSessionRecord['transportBinding'] | null,
  ): boolean {
    return this.store.setSessionTransportBinding(
      sessionId,
      workspacePath,
      binding,
    );
  }

  /**
   * Throws `Session not found` when `query.sessionId` names no session. A
   * session-scoped read is that session's activity (002 §6.2).
   */
  listEvents(query: EventQuery = {}) {
    const session =
      query.sessionId === undefined
        ? undefined
        : this.store.getSessionById(query.sessionId);
    const events = this.store.listEvents(query);
    if (session) this.recordConsumerRead(session);
    return events;
  }

  /**
   * Count a consumer's read or acknowledgement as its session's activity. It is
   * best effort: the read or acknowledgement has already succeeded, so an
   * unwritable store leaves the stamp for the next one.
   */
  private recordConsumerRead(session: AgentSessionRecord): void {
    const interval = Math.min(
      SESSION_READ_WRITE_INTERVAL_MS,
      this.sessionDormancyMs / 10,
    );
    // An UPDATE that matches no row still takes the writer lock, so decide from
    // the row already read. The store's own conditions still apply.
    if (
      session.endedAt ||
      session.status === 'suspended' ||
      (session.status === 'active' &&
        Date.now() - session.lastActiveAt.getTime() < interval)
    ) {
      return;
    }
    try {
      this.store.touchSessionOnRead(session.id);
    } catch (error) {
      if (!isUnwritableStoreError(error)) throw error;
    }
  }

  listObservationHistory(
    query: ObservationHistoryQuery = {},
  ): ObservationHistoryRecord[] {
    return this.store.listObservationHistory(query);
  }

  /**
   * Return a terminal materialization retry to automatic retry (002 §2.7):
   * its attempts and last error reset and its first retry delay starts again,
   * with its identity, envelope and admission position unchanged. The monitor
   * stays paused until the retry completes; once it does, the monitor takes
   * newer input in order. A watcher paused on the retry is woken at once.
   *
   * A retry whose observation is a verify artifact with cleanup authority in
   * effect (002 §2.8) is removed instead, with nothing recorded, and the
   * outcome is `verify-artifact-cleanup`: retrying it would only materialize
   * scratch work its owner asked to be cleaned up.
   *
   * @throws {@link MaterializationRetryNotFoundError} when no retry of this
   *   monitor in this workspace has the id.
   * @throws {@link MaterializationRetryTransitionError} when the retry is not
   *   terminal; a pending retry is still attempted automatically.
   */
  rearmMaterializationRetry(
    input: MaterializationRetryRepairInput,
  ): MaterializationRetryRepairResult {
    this.terminalRetryFor(input, 're-armed');
    const { outcome, retry } = this.store.rearmTerminalMaterializationRetry(
      input.retryId,
      { monitorId: input.monitorId, workspacePath: input.workspacePath },
    );
    this.wakeRetryRepairWaiters(input.workspacePath, input.monitorId);
    return { outcome, retry: retryDiagnostic(retry) };
  }

  /**
   * Give up a terminal materialization retry (002 §2.7): its observation is
   * recorded as an outstanding loss, with the retry's last error and the
   * optional reason, through the same loss record admission drops use (002
   * §2), and the retry is removed in the same transaction. The loss stays
   * reported by `doctorReport` and `explainMonitor` until a later event for
   * the observation's object key supersedes it. The monitor takes newer input
   * on its next tick once no other retained work remains ahead of it.
   *
   * A retry whose observation is a verify artifact with cleanup authority in
   * effect (002 §2.8) is removed with no loss recorded, and the outcome is
   * `verify-artifact-cleanup`: dropping it is the cleanup, not lost work, and
   * no later event could supersede a loss for that key. The store decides
   * this under the skip's own writer lock.
   *
   * Returns the retry as it was when it was removed.
   *
   * @throws {@link MaterializationRetryNotFoundError} when no retry of this
   *   monitor in this workspace has the id.
   * @throws {@link MaterializationRetryTransitionError} when the retry is not
   *   terminal; a pending retry is still attempted automatically.
   * @throws `RangeError` when the trimmed reason is longer than
   *   {@link MATERIALIZATION_RETRY_SKIP_REASON_MAX_LENGTH} characters.
   */
  skipMaterializationRetry(
    input: MaterializationRetrySkipInput,
  ): MaterializationRetryRepairResult {
    const reasonLength = input.reason?.trim().length ?? 0;
    if (reasonLength > MATERIALIZATION_RETRY_SKIP_REASON_MAX_LENGTH) {
      throw new RangeError(
        `Skip reason is ${String(reasonLength)} characters; at most ${String(MATERIALIZATION_RETRY_SKIP_REASON_MAX_LENGTH)} are allowed.`,
      );
    }
    const current = this.terminalRetryFor(input, 'skipped');
    // The same loss record every other drop gets (002 §2); the store writes it
    // inside the skip's own transaction, at the retry's admission position.
    const { outcome, retry } = this.store.skipMaterializationRetry(
      input.retryId,
      { monitorId: input.monitorId, workspacePath: input.workspacePath },
      observationLossRecord(
        current.envelope.observation,
        skippedRetryObservationData(current, input.reason),
      ),
    );
    this.wakeRetryRepairWaiters(input.workspacePath, input.monitorId);
    return { outcome, retry: retryDiagnostic(retry) };
  }

  /**
   * The retry an operator repair names, refused unless it belongs to the
   * given workspace/monitor and is terminal. The store re-checks both inside
   * its own transaction; this read exists to give a refusal its explanation.
   */
  private terminalRetryFor(
    input: MaterializationRetryRepairInput,
    verb: string,
  ): MaterializationRetryRecord {
    const current = this.store.getMaterializationRetry(input.retryId);
    if (
      current.monitorId !== input.monitorId ||
      current.workspacePath !== input.workspacePath
    ) {
      throw new MaterializationRetryNotFoundError(input.retryId);
    }
    if (current.status !== 'terminal') {
      const next = current.nextAttemptAt?.toISOString() ?? 'not scheduled';
      throw new MaterializationRetryTransitionError(
        input.retryId,
        `is ${current.status}, not terminal, so it cannot be ${verb}. It is still retried automatically (${String(current.attemptCount)} of ${String(MATERIALIZATION_RETRY_MAX_ATTEMPTS)} attempts failed; next attempt at ${next})`,
      );
    }
    return current;
  }

  /**
   * Follow tick's read-only admission predicates in order. Diagnostics cannot
   * run reaping, retry drains or notify reconciliation just to discover their
   * prerequisites; they share those operations' reads instead. A later tick
   * can still encounter concurrent edits or execution/storage failures.
   */
  private async heldReleaseBarrier(
    monitorId: string,
    workspacePath: string,
    scan: Awaited<ReturnType<typeof scanMonitors>>,
    now: Date,
    notify: NotifyRuntimeState,
  ): Promise<HeldNotifyBarrier> {
    // Duplicate ids abort the entire tick before lifecycle or source processing.
    if (scan.duplicateIds.length > 0) {
      return 'definition-rejected';
    }
    let monitor: MonitorDefinition;
    const ephemeral = monitorId.startsWith(EPHEMERAL_MONITOR_ID_PREFIX);
    if (ephemeral) {
      const declaration = this.store.findEphemeralMonitorById(monitorId);
      // Tick retires stale owners before querying declarations; persisted
      // `active` alone is insufficient.
      if (
        declaration &&
        this.sessionsDueForDormancy(now, workspacePath).some(
          (session) => session.id === declaration.sessionId,
        )
      ) {
        return 'owner-inactive';
      }
      if (declaration?.status !== 'active') {
        return 'declaration-retired';
      }
      const active = this.store.listActiveEphemeralMonitors(workspacePath);
      if (!active.some((record) => record.id === monitorId)) {
        const ownerStatus = this.store.findSessionById(
          declaration.sessionId,
        )?.status;
        if (ownerStatus === 'suspended') return 'owner-suspended';
        return ownerStatus !== 'active'
          ? 'owner-inactive'
          : 'workspace-mismatch';
      }
      // Source resolution precedes reconstruction on tick; missing plugins are
      // restorable dependencies, not a nonexistent definition file to repair.
      if (!this.registry.get(declaration.sourceName)) {
        return 'source-unavailable';
      }
      try {
        monitor = this.ephemeralRecordToMonitor(declaration);
      } catch {
        return 'declaration-invalid';
      }
    } else {
      const persistent = scan.monitors.find(
        ({ monitor }) => monitor.id === monitorId,
      )?.monitor;
      let current: DefinitionRead;
      try {
        ({ current } = await this.readHeldNotifyDefinition(
          monitorId,
          workspacePath,
          notify,
          persistent?.filePath,
          // A tick can take over admission while this read waits. That does not
          // make the definition invalid, and a report admits nothing.
          { acceptSuperseded: true },
        ));
      } catch (error) {
        // A competing admitted path is a definition barrier, not a failed
        // diagnostic. Tick still throws it; unrelated failures must propagate.
        if (error instanceof AmbiguousNotifyDefinitionError) {
          return 'definition-rejected';
        }
        throw error;
      }
      if (current === SUPERSEDED_DEFINITION || !current?.ok) {
        return 'definition-rejected';
      }
      monitor = current.monitor;
    }
    const source = this.registry.get(monitor.frontmatter.watch.type);
    if (!source) {
      return 'source-unavailable';
    }
    const invalid = ephemeral ? 'declaration-invalid' : 'definition-rejected';
    if (
      validateWatchScope(
        watchConfig(monitor.frontmatter.watch),
        source.scopeSchema,
        source.name,
      ).length > 0
    ) {
      return invalid;
    }
    // Tick drains older retries before validating captured holds. A read-only
    // report cannot predict a retry attempt's success, so name the prerequisite.
    if (this.hasRetainedWork(monitorId, workspacePath)) {
      return 'retained-work';
    }
    try {
      // Effective pacing edits drain captured work before scheduling. Reuse
      // reconciliation's complete read-only plan, including semantic policy keys.
      if (this.readNotifyEdit(monitor, notify).changed) {
        return 'none';
      }
    } catch {
      return 'capture-invalid';
    }
    return 'none';
  }

  async explainMonitor(
    input: MonitorExplainInput,
  ): Promise<MonitorExplainReport> {
    const now = input.now ?? new Date();
    const historyLimit = input.historyLimit ?? 10;
    const eventLimit = input.eventLimit ?? 10;
    // Retained work belongs to the workspace/monitor route, independently of
    // whether its current definition still exists or can be scheduled. Resolve
    // the same default scope as tick before any definition-error return.
    const workspacePath = input.workspacePath ?? input.monitorsDir;
    const stages: MonitorExplainStage[] = [];
    const scan = await this.scanDefinitions(input.monitorsDir, workspacePath);
    // Read retry metadata after asynchronous discovery so work admitted while
    // it waits is not omitted beside the later event and history reads. Keep
    // this before definition refusals, which still need retained-work metadata.
    const materializationRetries = this.store.materializationRetrySummary(
      input.monitorId,
      workspacePath,
    );
    const parseError = scan.errors.find(
      (error) => monitorIdFromFilePath(error.filePath) === input.monitorId,
    );
    const monitor = scan.monitors.find(
      (candidate) => candidate.monitor.id === input.monitorId,
    )?.monitor;
    const duplicate = scan.duplicateIds.find(
      (candidate) => candidate.id === input.monitorId,
    );

    // Discovery failures do not determine eligibility: held work has its own
    // captured/admitted definition authority and remains diagnosable.
    // Read through the same scoped state query used by notify reconciliation.
    let runtimeState;
    let notifyFailure: MonitorExplainStage | undefined;
    try {
      runtimeState = this.store.getMonitorState(input.monitorId, workspacePath);
    } catch (error) {
      if (!(error instanceof InvalidNotifyStateError)) throw error;
      notifyFailure = explainStage('notify', 'failure', error.message, {
        monitorId: error.monitorId,
        workspacePath: error.workspacePath,
      });
    }
    const eventScope = { monitorId: input.monitorId, workspacePath };
    // These rows have their own persisted scope and do not require notify state.
    const readHistory = (scopeProjections = false) => {
      const events = this.store.listEvents(eventScope);
      const projections = this.store.listDeliveryProjectionsForMonitor(
        input.monitorId,
        workspacePath,
      );
      // A global lead can hold foreign projections. Scope the rejection
      // fallback using all visible event IDs before limiting displayed history.
      const eventIds = scopeProjections
        ? new Set(events.map(({ id }) => id))
        : undefined;
      return {
        observations: this.store.listObservationHistory({
          ...eventScope,
          limit: historyLimit,
        }),
        events: events.slice(0, eventLimit),
        projections: eventIds
          ? projections.filter(({ eventId }) => eventIds.has(eventId))
          : projections,
        leadSessions: this.store
          .sessionsForWorkspace(workspacePath)
          .filter((session) => session.role === 'lead'),
      };
    };
    const rejectedHistory = () =>
      notifyFailure
        ? readHistory(true)
        : { observations: [], events: [], projections: [], leadSessions: [] };
    const notifyState = runtimeState?.notifyState;
    const lastObservationAt = runtimeState?.lastObservationAt;
    const holds =
      notifyState && hasNotifyHold(notifyState)
        ? describeHeldNotifyWork(
            input.monitorId,
            notifyState,
            await this.heldReleaseBarrier(
              input.monitorId,
              workspacePath,
              scan,
              now,
              notifyState,
            ),
            now,
          )
        : [];
    const holdStage = heldNotifyStage(holds);
    const receipt = notifyState?.disposition;
    // A receipt accounts for past discards. Persisted holds are present work
    // even beside an older receipt, and must agree with doctor's diagnosis.
    const rejectedHoldStage =
      notifyFailure ??
      holdStage ??
      (receipt
        ? explainStage(
            'notify',
            'ok',
            `${receipt.disposition}: discarded ${String(receipt.observations)} accepted observation(s) at ${receipt.recordedAt}.`,
            { ...receipt },
          )
        : undefined);

    if (parseError) {
      stages.push(
        explainStage(
          'definition',
          'failure',
          `MONITOR.md failed to parse or validate: ${parseError.error}`,
          { filePath: parseError.filePath },
        ),
      );
      if (rejectedHoldStage) {
        stages.push(rejectedHoldStage);
      }
      return {
        monitorId: input.monitorId,
        generatedAt: now,
        stages,
        verdict: explainVerdict(stages),
        ...rejectedHistory(),
        materializationRetries,
      };
    }

    if (!monitor) {
      stages.push(
        explainStage(
          'definition',
          'failure',
          `Monitor "${input.monitorId}" was not found in ${input.monitorsDir}.`,
        ),
      );
      if (rejectedHoldStage) {
        stages.push(rejectedHoldStage);
      }
      return {
        monitorId: input.monitorId,
        generatedAt: now,
        stages,
        verdict: explainVerdict(stages),
        ...rejectedHistory(),
        materializationRetries,
      };
    }

    if (duplicate) {
      stages.push(
        explainStage(
          'definition',
          'failure',
          `Monitor id "${input.monitorId}" is duplicated across ${String(duplicate.filePaths.length)} files.`,
          { filePaths: duplicate.filePaths },
        ),
      );
      if (rejectedHoldStage) {
        stages.push(rejectedHoldStage);
      }
      return {
        monitorId: input.monitorId,
        generatedAt: now,
        monitor: {
          id: monitor.id,
          displayName: monitor.displayName,
          filePath: monitor.filePath,
          sourceName: monitor.frontmatter.watch.type,
          urgency: monitor.frontmatter.urgency,
        },
        stages,
        verdict: explainVerdict(stages),
        ...rejectedHistory(),
        materializationRetries,
      };
    }

    const sourceName = monitor.frontmatter.watch.type;
    const source = this.registry.get(sourceName);
    const scopeErrors = source
      ? validateWatchScope(
          watchConfig(monitor.frontmatter.watch),
          source.scopeSchema,
          source.name,
        )
      : [`Unknown source "${sourceName}".`];
    if (scopeErrors.length > 0) {
      stages.push(
        explainStage(
          'definition',
          'failure',
          `Monitor definition is invalid: ${scopeErrors.join('; ')}`,
          { filePath: monitor.filePath, sourceName },
        ),
      );
      if (rejectedHoldStage) {
        stages.push(rejectedHoldStage);
      }
      // The preflight stops a rejected config before admission, so it adds no
      // drop, but a drop admitted under the earlier config stays outstanding
      // until a later observation supersedes it (002 §2). Report it beside the
      // definition failure, which stays the verdict: the drop cannot vanish
      // while the config is rejected, as doctor keeps it on the invalid rollup.
      const unretainedLoss = this.store.outstandingUnretainedObservationLoss(
        input.monitorId,
        workspacePath,
      );
      if (unretainedLoss) {
        stages.push(
          explainStage(
            'materialization',
            'failure',
            unretainedLossReason(unretainedLoss),
            unretainedLossDetails(unretainedLoss),
          ),
        );
      }
      return {
        monitorId: input.monitorId,
        generatedAt: now,
        monitor: {
          id: monitor.id,
          displayName: monitor.displayName,
          filePath: monitor.filePath,
          sourceName,
          urgency: monitor.frontmatter.urgency,
        },
        stages,
        verdict: explainVerdict(stages),
        ...rejectedHistory(),
        materializationRetries,
      };
    }

    stages.push(
      explainStage('definition', 'ok', 'Monitor definition is valid.', {
        filePath: monitor.filePath,
        sourceName,
      }),
    );

    if (notifyFailure) stages.push(notifyFailure);
    if (!notifyFailure) {
      const schedule = this.scheduleForMonitor(
        monitor,
        now,
        monitorAcquisition(
          this.store,
          workspacePath,
          monitor.id,
          this.targetAcquisitionKey(monitor),
        )?.attempted_at_ms,
      );
      const nextDueAt = schedule.due ? now : schedule.nextDueAt;
      const dueDescription = schedule.due
        ? 'due now'
        : nextDueAt
          ? `next due ${nextDueAt.toISOString()}`
          : 'waiting for a matching cron minute';
      stages.push(
        explainStage(
          'scheduling',
          'ok',
          `${describeCadence(this.cadenceForMonitor(monitor))}; ${dueDescription}.`,
          {
            due: schedule.due,
            ...(schedule.nextPollMs !== undefined
              ? { nextPollMs: schedule.nextPollMs }
              : {}),
            ...(nextDueAt ? { nextDueAt: nextDueAt.toISOString() } : {}),
            ...(lastObservationAt
              ? { lastObservationAt: lastObservationAt.toISOString() }
              : {}),
          },
        ),
      );
    }

    const { observations, events, projections, leadSessions } = readHistory();
    const { count: discarded, truncated } =
      monitor.frontmatter.notify?.strategy === 'throttle'
        ? this.store.throttleDiscards(
            input.monitorId,
            workspacePath,
            monitor.frontmatter.notify['suppress-for'],
          )
        : { count: 0, truncated: false };
    const discardedText = `${truncated ? 'at least ' : ''}${String(discarded)}`;
    // Each row is classified once by what it records (005 §6, "Which history
    // rows each stage reads"). Losses and retained-work drain reports are
    // `errored` rows, but they belong to Materialization, never to a failed
    // source call (issue #591).
    const history = classifyHistory(observations);
    const subject = history.find(({ kind }) => kind !== 'unrecognized');
    // While retained work remains no tick calls the source (002 §2.7), except
    // the tick that retained it, whose source failure still fails this stage.
    const retainedWork =
      materializationRetries.pending + materializationRetries.terminal > 0;
    const retainedSourceFailure = retainedWork
      ? retainingTickSourceFailure(history, materializationRetries)
      : undefined;
    const latestSourceOutcome = retainedWork
      ? retainedSourceFailure
      : subject?.kind === 'source-outcome'
        ? subject.row
        : undefined;
    if (observations.length === 0) {
      stages.push(
        explainStage(
          'observation',
          'failure',
          'No observation history has been recorded for this monitor.',
        ),
      );
    } else if (retainedSourceFailure) {
      stages.push(sourceOutcomeStage(retainedSourceFailure));
    } else if (retainedWork) {
      stages.push(
        explainStage(
          'observation',
          'ok',
          'The source is not called while retained materialization work remains (002 §2.7); the Materialization stage reports that work.',
          subject?.row.observationData,
        ),
      );
    } else if (!subject) {
      stages.push(
        explainStage(
          'observation',
          'pending',
          'No recent observation history row records an outcome this version recognizes.',
        ),
      );
    } else if (subject.row.result === 'no-change' && discarded > 0) {
      // The latest check was quiet, but the target did change earlier: saying
      // it "genuinely hasn't changed" would hide the discarded changes.
      stages.push(
        explainStage(
          'observation',
          'healthy',
          `Source ran and observed 0 changes since its previous check. ${discardedByThrottle(discardedText)}`,
          subject.row.observationData,
        ),
      );
    } else {
      stages.push(observationStage(subject));
    }

    // A healthy/idle observation means the watched target genuinely hasn't
    // changed (issue #94): the absence of downstream events/projections is the
    // *expected* outcome, not a fault, so the later stages must not render ✗.
    const observationHealthy =
      latestSourceOutcome?.result === 'no-change' ||
      latestSourceOutcome?.result === 'rebaselined';

    const suppressedUntil = notifyState?.suppressedUntil
      ? new Date(notifyState.suppressedUntil)
      : null;
    // A quiet latest tick cannot erase accepted work from earlier ticks. Holds
    // keep downstream stages pending until materialization actually occurs.
    let notifyPending = false;
    const heldMaterializationReason = holdStage
      ? `No monitor_events rows yet — ${holdStage.reason}`
      : null;
    if (holdStage) {
      notifyPending = true;
      stages.push(holdStage);
    } else if (suppressedUntil && suppressedUntil > now) {
      notifyPending = true;
      stages.push(
        explainStage(
          'notify',
          'pending',
          `throttle is suppressing new notifications until ${suppressedUntil.toISOString()}. Changes observed during the cooldown are discarded, not delivered later; ${discardedText} observation(s) discarded so far.`,
          {
            suppressedUntil: suppressedUntil.toISOString(),
            discardedObservations: discarded,
          },
        ),
      );
    } else if (!notifyFailure) {
      stages.push(
        explainStage(
          'notify',
          'ok',
          discarded > 0
            ? `No debounce, rollup, or throttle hold is currently active. ${discardedByThrottle(discardedText)}`
            : 'No debounce, rollup, or throttle hold is currently active.',
          discarded > 0 ? { discardedObservations: discarded } : undefined,
        ),
      );
    }

    // A dropped observation was never retained, so no retry summary reflects
    // it; the durable drop rows are its only trace (002 §2, §10.7). It outranks
    // the retry branches: retained work can still be recovered, a drop cannot.
    const unretainedLoss = this.store.outstandingUnretainedObservationLoss(
      input.monitorId,
      workspacePath,
    );
    if (unretainedLoss) {
      stages.push(
        explainStage(
          'materialization',
          'failure',
          unretainedLossReason(unretainedLoss),
          unretainedLossDetails(unretainedLoss),
        ),
      );
    } else if (materializationRetries.terminal > 0) {
      stages.push(
        explainStage(
          'materialization',
          'failure',
          terminalRetriesReason(
            input.monitorId,
            materializationRetries,
            workspacePath,
          ),
          { ...materializationRetries },
        ),
      );
    } else if (materializationRetries.pending > 0) {
      stages.push(
        explainStage(
          'materialization',
          'pending',
          withLastRetryError(
            `${String(materializationRetries.pending)} observation(s) are durably queued for materialization retry.`,
            materializationRetries,
            'pending',
          ),
          { ...materializationRetries },
        ),
      );
    } else if (events.length === 0) {
      // When no event has materialized yet because the notify layer has a queued
      // batch (actively settling or overdue-but-unflushed), materialization is
      // pending — not a failure. The observation was observed but the runtime
      // hasn't flushed it yet. Only treat it as failure when the notify layer is
      // clear and there is still nothing materialized (unexpected absence).
      stages.push(
        observationHealthy && holds.length === 0
          ? explainStage(
              'materialization',
              'healthy',
              'No events materialized — expected, because the source observed no changes (not a bug).',
            )
          : notifyPending
            ? explainStage(
                'materialization',
                'pending',
                heldMaterializationReason ??
                  'No monitor_events rows yet — the notify layer is holding the batch until the throttle window elapses.',
              )
            : explainStage(
                'materialization',
                'failure',
                'No monitor_events rows exist for this monitor.',
              ),
      );
    } else {
      stages.push(
        explainStage(
          'materialization',
          'ok',
          `${String(events.length)} recent monitor_events row(s) found.`,
          { eventIds: events.map((event) => event.id) },
        ),
      );
    }

    const materializationStage = stages.at(-1);
    const tagErrors = events.flatMap(({ tagsError }) =>
      tagsError ? [tagsError] : [],
    );
    if (materializationStage && tagErrors.length > 0) {
      materializationStage.status = 'failure';
      materializationStage.reason = [
        materializationStage.reason,
        ...tagErrors,
      ].join(' ');
    }
    if (events.length > 0 && projections.length === 0) {
      stages.push(
        explainStage(
          'delivery',
          'failure',
          leadSessions.length === 0
            ? 'No lead session is registered for this workspace, so events were not projected.'
            : 'No session_event_state projections exist for the materialized events.',
          { leadSessions: leadSessions.map((session) => session.id) },
        ),
      );
    } else if (events.length > 0) {
      const counts = projections.reduce<Record<string, number>>(
        (acc, projection) => {
          // A row the per-recipient net collapse suppressed was consumed with
          // its endpoint but never shown to the session, so it gets its own
          // count whatever its acknowledgement state (an acknowledgement, scoped
          // or bulk, can still reach it). It keys on the same `net_suppressed_at` marker
          // delivery's `notNetSuppressed()` excludes.
          const key = deliveryCountKey(projection);
          if (key !== undefined) acc[key] = (acc[key] ?? 0) + 1;
          return acc;
        },
        {},
      );
      // Per-recipient Interpret verdicts (G14, 002 §1.1.8): surface why a `prose`
      // delta was suppressed-as-not-substantive or fell back after a tool failure,
      // so "why nothing fired" is inspectable (capability C12). The verdict is
      // recorded right of the seam, on each projection.
      const interpretVerdicts = projections
        .filter((projection) => projection.interpretDecision)
        .map((projection) => ({
          sessionId: projection.sessionId,
          decision: projection.interpretDecision,
          ...(projection.interpretReason
            ? { reason: projection.interpretReason }
            : {}),
          ...(projection.interpretDigest
            ? { digest: projection.interpretDigest }
            : {}),
        }));
      const suppressedCount = interpretVerdicts.filter(
        (v) => v.decision === 'suppress',
      ).length;
      const interpretSuffix =
        suppressedCount > 0
          ? ` Interpret suppressed ${String(suppressedCount)} as not substantive (recorded per-recipient).`
          : '';
      // Explain absent reminders without changing state. Old claims explain
      // silence only when no fresh work remains; a reservation explains a
      // temporary same-band hold. Counts are session-scoped across monitors,
      // restricted to sessions this monitor still projects unread work into and
      // events in this workspace or the global scope.
      const reminderSessionIds = new Set(
        projections
          .filter(
            (projection) =>
              projection.deliveryState !== 'acknowledged' &&
              !projection.netSuppressed &&
              projection.interpretDecision !== 'suppress',
          )
          .map((projection) => projection.sessionId),
      );
      const reminderCounts: ReminderSessionCounts[] = [];
      const reminderBands: ReminderUrgency[] = ['normal', 'low'];
      for (const sessionId of reminderSessionIds) {
        for (const urgency of reminderBands) {
          reminderCounts.push({
            sessionId,
            urgency,
            unreadCount: this.store.unreadEventsForSession(
              sessionId,
              urgency,
              workspacePath,
            ).length,
            // Lease-aware (issue #300): a row reserved by an in-flight channel
            // push is not independently claimable, so it must not count as
            // pending here or the reminder-suppression diagnosis would disagree
            // with what a real claim would decide.
            pendingCount: this.pendingForClaim(
              sessionId,
              urgency,
              workspacePath,
            ).length,
            // Split out from claimedCount (round 10): a leased row is NOT a
            // durable claim and must never be reported as one an ack can clear.
            leasedCount: this.leasedPendingCount(
              sessionId,
              urgency,
              workspacePath,
            ),
          });
        }
      }
      const reminderSuppression = diagnoseReminderSuppression(reminderCounts);
      const reminderSuffix =
        reminderSuppression.length > 0
          ? ` ${reminderSuppression.map((finding) => finding.message).join(' ')}`
          : '';

      // Definition-drift diagnostic (issue #451): a pending event whose OWN
      // stored `definitionFingerprint` differs from the monitor's CURRENT
      // fingerprint was observed under a since-edited definition (anything
      // `definitionFingerprint` covers: urgency, body, name, source and its
      // configuration, shape, payload, baseline strategy). "Pending" means
      // unacknowledged AND still deliverable: a projection already
      // net-collapsed or Interpret-suppressed never delivers and is excluded.
      // Not itself a bug — the event still delivers with what was in force when
      // it was observed — but an author debugging an unexpected delivery needs
      // to see that the definition has changed. A `null` fingerprint (a row from
      // before the field existed) is "unknown", never flagged. Counted over ALL
      // pending events for the monitor, not the `eventLimit`-bounded list above,
      // with a single synchronous query.
      const staleEventIds = this.store.pendingEventIdsOutsideDefinition(
        input.monitorId,
        workspacePath,
        definitionFingerprint(monitor),
      );
      const staleSuffix =
        staleEventIds.length > 0
          ? ` ${String(staleEventIds.length)} pending event(s) in total predate the monitor's current definition (its urgency, body, name, source configuration, shape, payload or baseline strategy changed since they were observed) — they will still deliver with the urgency/body in force when THEY were observed, not the current one, unless a newer change to the same object supersedes them.`
          : '';

      const deliveryDetails: Record<string, unknown> = { ...counts };
      if (interpretVerdicts.length > 0) {
        deliveryDetails['interpret'] = interpretVerdicts;
      }
      if (reminderSuppression.length > 0) {
        deliveryDetails['reminderSuppression'] = reminderSuppression;
      }
      if (staleEventIds.length > 0) {
        deliveryDetails['staleDefinitionEventIds'] = staleEventIds;
      }
      const tally = Object.entries(counts)
        .map(([state, count]) => `${state}: ${String(count)}`)
        .join(', ');
      const deliveryReason = tally
        ? `Events are projected to lead sessions (${tally}).`
        : 'No retained projections belong to current lead sessions.';
      stages.push(
        explainStage(
          'delivery',
          'ok',
          `${deliveryReason}${interpretSuffix}${reminderSuffix}${staleSuffix}`,
          deliveryDetails,
        ),
      );
    } else {
      stages.push(
        observationHealthy && holds.length === 0
          ? explainStage(
              'delivery',
              'healthy',
              'Nothing to deliver — the source observed no changes, so there is no signal to project (not a bug).',
            )
          : explainStage(
              'delivery',
              'pending',
              'Delivery has not started because no event has materialized yet.',
            ),
      );
    }

    return {
      monitorId: input.monitorId,
      generatedAt: now,
      monitor: {
        id: monitor.id,
        displayName: monitor.displayName,
        filePath: monitor.filePath,
        sourceName,
        urgency: monitor.frontmatter.urgency,
      },
      stages,
      verdict: explainVerdict(stages),
      observations,
      events,
      projections,
      leadSessions,
      materializationRetries,
    };
  }

  /** The newest history rows, classified, for finding the latest of one kind. */
  private recentHistory(
    monitorId: string,
    workspacePath: string,
  ): ClassifiedHistoryRow[] {
    return classifyHistory(
      this.store.listObservationHistory({
        monitorId,
        workspacePath,
        limit: 10,
      }),
    );
  }

  /**
   * The error of the latest source call, if it failed: the same history rows
   * `monitor explain` reads for its Observation stage (005 §6).
   */
  private latestObservationError(
    monitorId: string,
    workspacePath: string,
  ): string | undefined {
    const latest = this.recentHistory(monitorId, workspacePath).find(
      ({ kind }) => kind !== 'unrecognized',
    );
    if (latest?.kind !== 'source-outcome' || latest.row.result !== 'errored') {
      return undefined;
    }
    return (
      displayObservationError(latest.row.observationData['error']) ??
      'the source observation errored'
    );
  }

  /** The source's own verdict on its persisted state; a diagnostic never throws. */
  private sourceHealthFor(
    monitor: MonitorDefinition,
    workspacePath: string,
  ): SourceHealthProblem | undefined {
    const { type, ...config } = monitor.frontmatter.watch;
    try {
      return this.registry
        .get(type)
        ?.describeHealth?.(
          config,
          this.store.getMonitorState(monitor.id, workspacePath).sourceState,
        );
    } catch {
      return undefined;
    }
  }

  /**
   * Produce a workspace-wide, durable-state health report — the read-only
   * diagnosis behind `agentmonitors doctor` (005 §"doctor", issue #267). Unlike
   * {@link explainMonitor} (single-monitor, staged) this rolls up every monitor
   * in the tree plus the workspace's lead-session state, so an author can answer
   * "is my monitoring working, and if not, where is it broken?" from one call.
   *
   * All reads are in-process against the persisted store, so the report is valid
   * whether or not a daemon is running (the daemon writes the same SQLite file).
   * The CLI adds the project-enabled and daemon-reachable checks, which are
   * CLI-only concerns core does not model.
   */
  async doctorReport(input: DoctorReportInput): Promise<MonitorDoctorReport> {
    const now = input.now ?? new Date();
    const historyLimit = input.historyLimit ?? 1;
    const { monitorsDir, workspacePath } = input;

    // Doctor is a diagnostic surface: a stat failure (permissions, transient
    // FS race after existsSync) is reported as "no monitors directory", never
    // thrown — a crashing doctor cannot diagnose anything.
    const monitorsDirExists =
      (await this.statDefinition(monitorsDir, workspacePath)) === 'directory';

    const scan = await this.scanDefinitions(monitorsDir, workspacePath);
    const parseErrors: DoctorParseError[] = scan.errors.map((error) => ({
      id: monitorIdFromFilePath(error.filePath) || error.filePath,
      error: error.error,
    }));

    // Include state whose definition is missing, rejected or retired. A bad
    // row must leave other routes' holds and receipts diagnosable.
    const invalidNotifyIds = new Set<string>();
    const lastObservations = new Map<string, Date>();
    const notifyStateErrors: NonNullable<
      MonitorDoctorReport['notifyStateErrors']
    > = [];
    const heldNotifyWork: HeldNotifyWork[] = [];
    const heldNotifyDispositions: HeldNotifyDisposition[] = [];
    for (const { monitorId, state, lastObservationAt } of workspaceNotifyStates(
      this.store,
      workspacePath,
    )) {
      if (lastObservationAt) lastObservations.set(monitorId, lastObservationAt);
      if (state instanceof InvalidNotifyStateError) {
        invalidNotifyIds.add(monitorId);
        notifyStateErrors.push({
          monitorId,
          workspacePath,
          error: state.message,
        });
        continue;
      }
      if (hasNotifyHold(state)) {
        heldNotifyWork.push(
          ...describeHeldNotifyWork(
            monitorId,
            state,
            await this.heldReleaseBarrier(
              monitorId,
              workspacePath,
              scan,
              now,
              state,
            ),
            now,
          ),
        );
      }
      if (state.disposition) heldNotifyDispositions.push(state.disposition);
    }

    const leadSessions = this.store
      .sessionsForWorkspace(workspacePath)
      .filter((session) => session.role === 'lead');

    // A duplicate id has no unambiguous current definition. Keep its retained
    // work in the orphaned group exactly once, rather than attributing it to
    // each conflicting definition and multiplying the reported obligations.
    const duplicateMonitorIds = new Set(scan.duplicateIds.map(({ id }) => id));
    const { lastEvents, eventTagErrors } = workspaceEventDiagnostics(
      this.store,
      workspacePath,
    );
    const monitors: DoctorMonitorRollup[] = [];
    let invalidCount = 0;
    for (const { monitor } of scan.monitors) {
      const sourceName = monitor.frontmatter.watch.type;
      const source = this.registry.get(sourceName);
      const scopeErrors = source
        ? validateWatchScope(
            watchConfig(monitor.frontmatter.watch),
            source.scopeSchema,
            source.name,
          )
        : [`Unknown source "${sourceName}".`];

      // A rejected scope is not safe input to scheduling (for example, an
      // invalid interval would throw from parseDuration). Preserve the shared
      // validation diagnostic and leave its due time unknown until correction.
      // Valid scopes retain the existing scheduler and its timezone diagnostic;
      // unrelated scheduling failures are not swallowed by this boundary.
      const schedulable =
        scopeErrors.length === 0 && !invalidNotifyIds.has(monitor.id);
      const lastAttemptMs = schedulable
        ? monitorAcquisition(
            this.store,
            workspacePath,
            monitor.id,
            this.targetAcquisitionKey(monitor),
          )?.attempted_at_ms
        : undefined;
      let schedule = schedulable
        ? this.scheduleForMonitor(monitor, now, lastAttemptMs)
        : undefined;
      // A watcher paces its own pulls, so the poll loop does not limit it.
      let pollLimit: DoctorMonitorRollup['pollLimit'];
      if (schedule && input.pollMs !== undefined && !source?.watch) {
        const cadence = this.cadenceForMonitor(monitor);
        if (cadence.kind === 'interval') {
          // A monitor is acquired on the first tick at or after it is due.
          const effectiveMs =
            Math.max(1, Math.ceil(cadence.intervalMs / input.pollMs)) *
            input.pollMs;
          if (effectiveMs > cadence.intervalMs) {
            pollLimit = {
              intervalMs: cadence.intervalMs,
              pollMs: input.pollMs,
              effectiveMs,
            };
            const nextMs =
              lastAttemptMs === undefined
                ? now.getTime()
                : lastAttemptMs + effectiveMs;
            schedule = {
              ...schedule,
              due: now.getTime() >= nextMs,
              nextDueAt: new Date(Math.min(nextMs, 8.64e15)),
            };
          }
        }
      }
      const validationErrors = scopeErrors;
      const warnings = monitorKeyWarnings(monitor, source);
      const valid = validationErrors.length === 0;
      if (!valid) invalidCount += 1;

      const history = this.store.listObservationHistory({
        monitorId: monitor.id,
        // Scope to this workspace (issue #345 / #307) so a same-id monitor in
        // another workspace cannot leak its observation history here — mirrors
        // the `monitor_events` scoping below and in explainMonitor.
        workspacePath,
        limit: historyLimit,
      });
      // "Never observed" means no completed observation tick AND no recorded
      // observation-history row (issue #267). An errored-only monitor DID run, so
      // it is not "never observed" even though `lastObservationAt` is unset —
      // and its `lastObservedAt` falls back to the newest history row's
      // timestamp so the rollup never prints "never" for a monitor that ran.
      // An errored run does not advance `lastObservationAt`, which would leave
      // the report dating a failure to the last run that worked.
      const completedAt = lastObservations.get(monitor.id);
      const [newest] = history;
      // Loss and retained-work reports are `errored` rows too, but no source
      // call was made for them.
      const newestRun = this.recentHistory(monitor.id, workspacePath).find(
        ({ kind }) => kind === 'source-outcome',
      )?.row;
      const lastObservedAt =
        newestRun?.result === 'errored' &&
        (!completedAt || newestRun.createdAt > completedAt)
          ? newestRun.createdAt
          : (completedAt ?? newest?.createdAt);
      const neverObserved = lastObservedAt === undefined;

      const nextDueAt = schedule?.due ? now : schedule?.nextDueAt;

      const lastEventAt = lastEvents.get(monitor.id);

      const delivery = {
        unread: 0,
        claimed: 0,
        acknowledged: 0,
        netSuppressed: 0,
      } satisfies DoctorDeliveryCounts;
      for (const projection of this.store.listDeliveryProjectionsForMonitor(
        monitor.id,
        workspacePath,
      )) {
        const key = deliveryCountKey(projection);
        if (key !== undefined) delivery[key] += 1;
      }
      const materializationRetries = duplicateMonitorIds.has(monitor.id)
        ? undefined
        : this.store.materializationRetrySummary(monitor.id, workspacePath);
      // Like retained work, a duplicated id's drops belong to its orphan group
      // once, not to each conflicting definition.
      const unretainedObservationLoss = duplicateMonitorIds.has(monitor.id)
        ? undefined
        : this.store.outstandingUnretainedObservationLoss(
            monitor.id,
            workspacePath,
          );

      const observationError =
        valid && !duplicateMonitorIds.has(monitor.id)
          ? this.latestObservationError(monitor.id, workspacePath)
          : undefined;
      const sourceHealth =
        valid && !duplicateMonitorIds.has(monitor.id)
          ? this.sourceHealthFor(monitor, workspacePath)
          : undefined;

      monitors.push({
        ...(sourceHealth ? { sourceHealth } : {}),
        ...(observationError !== undefined ? { observationError } : {}),
        ...(sourceHealth || observationError !== undefined
          ? { filePath: monitor.filePath }
          : {}),
        id: monitor.id,
        displayName: monitor.displayName,
        sourceName,
        urgency: monitor.frontmatter.urgency,
        valid,
        ...(valid ? {} : { validationError: validationErrors.join('; ') }),
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(lastObservedAt ? { lastObservedAt } : {}),
        neverObserved,
        due: valid && (schedule?.due ?? false),
        ...(nextDueAt ? { nextDueAt } : {}),
        cadence: describeCadence(this.cadenceForMonitor(monitor)),
        ...(pollLimit ? { pollLimit } : {}),
        ...(lastEventAt ? { lastEventAt } : {}),
        delivery,
        ...(materializationRetries ? { materializationRetries } : {}),
        ...(unretainedObservationLoss ? { unretainedObservationLoss } : {}),
      });
    }

    // Discover routes from metadata, not captured envelopes or a capped row
    // listing. Capacity is per monitor, so a full outbox cannot hide another.
    // A rollup row represents its id's recovery obligations exactly when it
    // carries the retry summary (one parsed, non-duplicated definition). Every
    // other id with retained work or an outstanding drop is attributed once:
    // to its live ephemeral monitor, or else to an orphan group, so neither
    // can disappear with its definition or its declaration (002 §2).
    const representedMonitorIds = new Set(
      monitors
        .filter(
          ({ materializationRetries }) => materializationRetries !== undefined,
        )
        .map(({ id }) => id),
    );
    const retainedMonitorIds = new Set(
      this.store.materializationRetryMonitorIds(workspacePath),
    );
    const orphanedMonitorWork: OrphanedMonitorWork[] = [];
    const ephemeralMonitorWork: EphemeralMonitorWork[] = [];
    for (const monitorId of [
      ...new Set([
        ...retainedMonitorIds,
        ...this.store.unretainedObservationMonitorIds(workspacePath),
      ]),
    ]
      .filter((id) => !representedMonitorIds.has(id))
      .sort()) {
      const unretainedObservationLoss =
        this.store.outstandingUnretainedObservationLoss(
          monitorId,
          workspacePath,
        );
      const materializationRetries = retainedMonitorIds.has(monitorId)
        ? this.store.materializationRetrySummary(monitorId, workspacePath)
        : undefined;
      if (!materializationRetries && !unretainedObservationLoss) continue;
      const work = {
        ...(materializationRetries ? { materializationRetries } : {}),
        ...(unretainedObservationLoss ? { unretainedObservationLoss } : {}),
      };
      const ephemeral = monitorId.startsWith(EPHEMERAL_MONITOR_ID_PREFIX);
      // A live ephemeral monitor never has a definition file; its work is its
      // own, not orphaned. Once cancelled or reaped it is retired, and its
      // obligations stay visible as an orphan like a removed definition's.
      const declaration = ephemeral
        ? this.store.findEphemeralMonitorById(monitorId)
        : null;
      if (declaration?.status === 'active') {
        // The tick's own preflight (`evaluateMonitorOnTick`): a persisted scope
        // the source now rejects is skipped on every tick and cannot be edited.
        // An unknown source or an unrebuildable record is an errored
        // observation on the tick, not a scope rejection, so it is not
        // reported here; doctor must not throw while diagnosing it.
        const liveSource = this.registry.get(declaration.sourceName);
        let scopeErrors: string[] = [];
        if (liveSource) {
          try {
            scopeErrors = validateWatchScope(
              watchConfig(
                this.ephemeralRecordToMonitor(declaration).frontmatter.watch,
              ),
              liveSource.scopeSchema,
              liveSource.name,
            );
          } catch {
            scopeErrors = [];
          }
        }
        ephemeralMonitorWork.push({
          monitorId,
          sessionId: declaration.sessionId,
          ...work,
          ...(scopeErrors.length > 0
            ? { validationError: scopeErrors.join('; ') }
            : {}),
        });
      } else {
        orphanedMonitorWork.push({
          monitorId,
          monitorKind: ephemeral ? 'ephemeral' : 'persistent',
          ...work,
        });
      }
    }

    return {
      generatedAt: now,
      heldNotifyWork,
      heldNotifyDispositions,
      ...(notifyStateErrors.length > 0 ? { notifyStateErrors } : {}),
      ...(eventTagErrors.length > 0 ? { eventTagErrors } : {}),
      monitorsDir,
      workspacePath,
      monitorsDirExists,
      monitors,
      orphanedMonitorWork,
      ephemeralMonitorWork,
      invalidCount,
      duplicateIds: scan.duplicateIds,
      parseErrors,
      leadSessions,
      hasLeadSession: leadSessions.length > 0,
    };
  }

  /** Post to one active lead session and return the stable event id for acknowledgement. */
  postMessage(input: PostMessageInput): {
    eventId: string;
    hookStateRefreshError?: string;
  } {
    const message = postMessageInputSchema.parse(input);
    const retryMs = message.requireAck
      ? (message.resurfaceAfterMs ?? 300_000)
      : 0;
    const maxResurfaces = message.requireAck ? (message.maxResurfaces ?? 2) : 0;
    const { eventId, created } =
      message.key === undefined
        ? {
            eventId: this.store.insertMessage(
              message.sessionId,
              message.body,
              retryMs,
              maxResurfaces,
            ).id,
            created: true,
          }
        : this.store.insertMessageOnce(
            message.sessionId,
            message.body,
            retryMs,
            maxResurfaces,
            message.key,
            message.workspacePath,
          );
    if (!created) return { eventId };
    try {
      this.refreshHookState(message.sessionId);
      return { eventId };
    } catch (error) {
      return { eventId, hookStateRefreshError: errorMessage(error) };
    }
  }

  /**
   * Acknowledge events for a session. Omitting `eventIds` acknowledges every
   * unacknowledged event for the session, including net-suppressed and
   * Interpret-suppressed ones, **except all rows** currently leased by an
   * outstanding delivery reservation (issue #300) — `reservedEventIds`
   * returns every candidate held by every live reservation for this session,
   * so more than one row can be excluded at once. Those rows are left unread
   * so they can still be redelivered if a reservation is released rather
   * than committed.
   *
   * Returns how many events went from unread to acknowledged. Throws, and
   * acknowledges nothing, when the session does not exist or any of `eventIds`
   * is not one of its events. A successful call is the session's activity
   * (002 §6.2).
   */
  acknowledgeSession(sessionId: string, eventIds?: string[]): number {
    const session = this.store.getSessionById(sessionId);
    let ids = eventIds;
    if (!ids) {
      // Exclude rows currently LEASED by an in-flight channel-push reservation
      // (issue #300, PR #445 review round 10): acknowledging a leased-but-
      // unclaimed row before the push resolves can permanently lose it — if
      // the push later rejects/disconnects, `releaseDelivery` returns the row
      // to `pending`, but it would already be (wrongly) acknowledged and would
      // never redeliver. A scoped ack (explicit `eventIds`, e.g. from a hook
      // body-injection instruction) is a deliberate caller choice naming rows
      // it actually saw and is NOT filtered here.
      const reserved = this.reservations.reservedEventIds(sessionId);
      ids = this.store
        .unacknowledgedEventIdsForSession(sessionId)
        .filter((id) => !reserved.has(id));
    }
    const acknowledged = this.store.acknowledgeEvents(sessionId, ids);
    this.recordConsumerRead(session);
    this.refreshHookStateAfterCommit(sessionId);
    return acknowledged;
  }

  /**
   * Retract a caller-supplied SET of a synthetic object's events by id, across
   * every session they projected into (issue #407): removes the shared
   * `monitor_events` rows, their per-recipient projections, snapshots, and the
   * affected sessions' seeded cursors, then refreshes each affected session's
   * hook-state so its cached unread counts drop the retracted events.
   *
   * Used by `verify --use-workspace-daemon` to erase the create/delete events its
   * own throwaway scratch file generated against the live workspace daemon, so a
   * later session never sees a spurious `File deleted: agentmonitors-verify-…`.
   * The caller passes the exact event ids it observed for that file (it created
   * and deleted it), so a real event sharing the same watched path is never
   * swept. Never point this at real monitored events.
   *
   * @returns the number of `monitor_events` rows removed.
   */
  retractObjectEvents(input: {
    workspacePath?: string | null;
    monitorId: string;
    objectKey: string;
    eventIds: string[];
  }): number {
    const { removedEventIds, affectedSessionIds } =
      this.store.retractObjectEvents(input);
    for (const sessionId of affectedSessionIds) {
      this.refreshHookStateAfterCommit(sessionId);
    }
    return removedEventIds.length;
  }

  /**
   * Install a durable, self-expiring tombstone for a synthetic object key and
   * retract any events it already has, so a `verify --use-workspace-daemon` run
   * can prove delivery and then clean up its OWN scratch file WITHOUT blocking a
   * full poll interval for the file's deletion to re-materialize (issue #414 —
   * the #407 wait doubled verify's runtime). verify calls this the instant it has
   * proven delivery: the create event is retracted now, and the tombstone makes
   * the daemon auto-retract the pending `File deleted: agentmonitors-verify-…` on
   * the very tick it appears (see {@link applyObjectSuppressions}), before any
   * later session can observe it — preserving #407's no-leak guarantee.
   *
   * MUST only target a synthetic object key no real monitored file shares
   * (verify's `…/agentmonitors-verify-<token><ext>` scratch path): the retraction
   * and the daemon-side sweep both delete BY KEY, so a real event at a genuine
   * watched path must never be passed here.
   *
   * @returns the number of already-materialized events retracted immediately.
   */
  suppressObjectEvents(input: {
    workspacePath?: string | null;
    monitorId: string;
    objectKey: string;
    /** How long the tombstone stays active (ms) before the daemon purges it. */
    ttlMs: number;
    now?: Date;
  }): number {
    // Trust-boundary guard (issue #418): the durable tombstone + by-KEY sweep this
    // installs is safe ONLY for a synthetic verify scratch key that no real
    // monitored file ever shares. Reject anything else so a real event at a genuine
    // watched path can never be tombstoned and swept by key — which would eat a
    // later, genuine event at that very path. A literal watched file verify created
    // must be cleaned up via the id-scoped {@link retractObjectEvents} instead.
    if (!isVerifyScratchObjectKey(input.objectKey)) {
      throw new Error(
        `suppressObjectEvents refuses a non-synthetic object key "${input.objectKey}": the durable tombstone + by-key sweep is only safe for a verify scratch path (agentmonitors-verify-<token>). Retract a real object's events by id (retractObjectEvents) instead.`,
      );
    }
    const now = input.now ?? new Date();
    // Normalize the workspace scope ONCE and apply the SAME value to both the
    // durable tombstone and the immediate retraction (issue #418 review). An
    // omitted `workspacePath` means the workspace-agnostic (NULL) scope, NOT "every
    // workspace": passing `null` (never `undefined`) to `retractObjectEventsByKey`
    // keeps this initial deletion scoped to exactly the rows the tombstone will
    // later match, so it can never sweep another workspace's events. The unscoped
    // (all-workspace) by-key sweep remains an explicit opt-in only a direct
    // `retractObjectEventsByKey` caller can request.
    const workspacePath = input.workspacePath ?? null;
    this.store.upsertObjectSuppression({
      monitorId: input.monitorId,
      objectKey: input.objectKey,
      workspacePath,
      createdAt: now,
      expiresAt: new Date(now.getTime() + input.ttlMs),
    });
    const { removedEventIds, affectedSessionIds } =
      this.store.retractObjectEventsByKey({
        monitorId: input.monitorId,
        objectKey: input.objectKey,
        workspacePath,
      });
    for (const sessionId of affectedSessionIds) {
      this.refreshHookStateAfterCommit(sessionId);
    }
    return removedEventIds.length;
  }

  /**
   * Runtime-tick sweep (issue #414): retract any events whose object key is under
   * an active {@link objectEventSuppressions} tombstone, then purge expired
   * tombstones. Runs at the END of every {@link tick}, so a scratch file's
   * deletion event — materialized earlier in the SAME tick — is erased before the
   * tick returns and thus before any later session can claim it. Purging on the
   * same pass means an interrupted verify run (or a delete that never came)
   * leaves nothing permanent once its short TTL lapses.
   */
  private applyObjectSuppressions(now: Date, workspacePath: string): void {
    for (const suppression of this.store.activeObjectSuppressions(
      workspacePath,
      now,
    )) {
      const { affectedSessionIds } = this.store.retractObjectEventsByKey({
        monitorId: suppression.monitorId,
        objectKey: suppression.objectKey,
        workspacePath: suppression.workspacePath,
      });
      for (const sessionId of affectedSessionIds) {
        this.refreshHookStateAfterCommit(sessionId);
      }
    }
    this.store.purgeExpiredObjectSuppressions(now);
  }

  /**
   * Claim the pending delivery for a session at a lifecycle point (002 §9) —
   * decide the delivery and apply it (mark claimed) in one atomic step. This is
   * the immediate, single-call path the hook transport uses.
   *
   * The reserve → commit path ({@link reserveDelivery}/{@link commitDelivery})
   * splits the same decision from its persistence, so a transport that must
   * surface the claim over a fallible channel can defer the claim until the push
   * succeeds (006 §4, issue #300); this method is exactly `decide → apply`.
   *
   * `maxEvents` bounds how many delivered events a **`turn-interruptible`
   * high-urgency** claim actually surfaces AND claims (issue #299). A transport
   * whose surface is length-bounded — the hook-deliver transport renders into a
   * 4000-char `additionalContext` (006 §5.1) — first sizes how many whole event
   * blocks fit (via {@link previewSettledHighDelivery}) and passes that count, so
   * we claim ONLY the events it renders and leave the truncated-away remainder
   * pending (`first_notified_at` NULL) to re-deliver at the next context event.
   * `undefined` (the default, and every non-capped caller such as the channel
   * transport) claims the full delivered set exactly as before. It has no effect
   * on the reminder / low / recap branches, which inject no per-event bodies
   * (reminders) or already self-heal by re-showing all unread (recap, 006 §5.5).
   *
   * `null` only ever means "nothing to deliver".
   *
   * @throws Error `Session not found` when `sessionId` names no session.
   */
  claimDelivery(
    sessionId: string,
    lifecycle: DeliveryLifecycle,
    maxEvents?: number,
  ): DeliveryClaim | null {
    this.store.getSessionById(sessionId);
    this.store.touchSession(sessionId);
    const decision = this.decideDelivery(
      sessionId,
      lifecycle,
      maxEvents,
      this.deliveryDecisionNow(),
    );
    if (!decision) return null;
    this.applyDelivery(decision);
    return decision.claim;
  }

  /**
   * Reserve — but do NOT yet claim — the pending delivery for a session at a
   * lifecycle point (006 §4, issue #300). Returns the SAME {@link DeliveryClaim}
   * a {@link claimDelivery} would (rendered from the identical decision) plus an
   * opaque `reservationId`, and LEASES the underlying rows so the hook transport
   * will not double-surface them (the cross-transport dedup boundary of 006 §4.5,
   * now enforced from reserve time). Crucially it performs **no** store mutation:
   * `first_notified_at` ("was surfaced") is stamped only when the caller
   * {@link commitDelivery} after a successful surface. On a failed/disconnected
   * push the caller {@link releaseDelivery}, returning the rows to the hook path.
   * If the caller does neither, the lease self-expires and the rows re-deliver.
   *
   * Monitor events commit after output. Direct posts use
   * {@link preparePostDelivery} before output to consume each offer once.
   */
  reserveDelivery(
    sessionId: string,
    lifecycle: DeliveryLifecycle,
    maxEvents?: number,
    options?: {
      /** Background transport polling is not evidence of session activity. */
      passive?: boolean;
      /** Eligible settled-high representatives to lease for a turn-interruptible delivery. */
      eventIds?: readonly string[];
      /** Whether direct posts are eligible for this route. Defaults to true. */
      includeDirectPosts?: boolean;
      /** A measured standalone reminder. Null requires a delivery with event bodies. */
      expectedReminder?: DeliveryClaim | null;
    },
  ): DeliveryReservation | null {
    if (options?.eventIds !== undefined && lifecycle !== 'turn-interruptible') {
      throw new Error(
        'Selecting reservation events requires turn-interruptible delivery',
      );
    }
    if (!options?.passive) this.store.touchSession(sessionId);
    const now = new Date();
    const decision = this.decideDelivery(
      sessionId,
      lifecycle,
      maxEvents,
      this.deliveryDecisionNow(),
      options?.eventIds,
      options?.includeDirectPosts,
    );
    if (!decision) return null;
    const expectedReminder = options?.expectedReminder;
    if (
      expectedReminder === null
        ? decision.claim.events.length === 0
        : expectedReminder !== undefined &&
          !isDeepStrictEqual(decision.claim, expectedReminder)
    ) {
      return null;
    }
    const { reservationId, expiresAt } = this.reservations.add({
      sessionId: decision.sessionId,
      candidates: decision.candidates,
      renderedDiffs: decision.renderedDiffs,
      isRecap: decision.isRecap,
      claim: decision.claim,
      reservedAtMs: now.getTime(),
    });
    // Refresh the hook-state projection so it reflects the lease immediately: the
    // reserved rows are now hidden from `pendingForClaim`, so the file stops
    // advertising them as claimable while the push is in flight (issue #300).
    // This writes only the derived hook-state cache — it does NOT claim the rows.
    try {
      this.refreshHookState(decision.sessionId);
    } catch (error) {
      // The caller has not received the reservation ID and cannot release it.
      this.reservations.remove(reservationId);
      throw error;
    }
    return {
      reservationId,
      claim: decision.claim,
      expiresAt,
      canWake:
        decision.candidates.length > 0 &&
        decision.candidates.every(
          (event) =>
            event.monitorId !== POST_MONITOR_ID &&
            event.wakeOnDelivery === true,
        ),
    };
  }

  /**
   * Durably consume the rendered post offers before a transport presents them.
   * A reservation grants permission once, including across a lost IPC reply.
   * The later commit ends resurfacing for a truncated post and applies monitor claims.
   */
  preparePostDelivery(
    reservationId: string,
    presentedEventIds: readonly string[],
    truncatedEventId?: string,
  ): boolean {
    const plan = this.reservations.get(reservationId);
    if (!plan || plan.postsPrepared) return false;
    const presented = new Set(presentedEventIds);
    const posts = plan.candidates
      .filter(
        (event) =>
          event.monitorId === POST_MONITOR_ID && presented.has(event.id),
      )
      .map((event) => event.id);
    if (
      !this.store.claimPostOffers(
        plan.sessionId,
        posts,
        plan.claim.lifecycle,
        plan.reservedAtMs,
      )
    ) {
      return false;
    }
    plan.postsPrepared = true;
    if (truncatedEventId && posts.includes(truncatedEventId)) {
      plan.truncatedPostId = truncatedEventId;
    }
    return true;
  }

  /**
   * Commit a reservation from {@link reserveDelivery} after its claim was
   * surfaced (006 §4, issue #300): apply the deferred claim (mark the reserved
   * rows claimed, "was surfaced" — BP2, not acknowledged), returning the claim.
   * Returns `null` if the reservation is unknown or has expired. A stale
   * commit leaves uncommitted monitor claims eligible and cannot repeat a
   * prepared post offer. A bounded recap can pass the event IDs it presented
   * to leave omitted groups eligible.
   */
  commitDelivery(
    reservationId: string,
    presentedEventIds?: readonly string[],
  ): DeliveryClaim | null {
    const plan = this.reservations.take(reservationId);
    if (!plan) return null;
    let candidates = plan.candidates;
    if (plan.postsPrepared) {
      candidates = candidates.filter(
        (event) => event.monitorId !== POST_MONITOR_ID,
      );
    }
    if (plan.isRecap && presentedEventIds !== undefined) {
      const presented = new Set(presentedEventIds);
      const representedGroups = new Set(
        plan.candidates
          .filter((event) => presented.has(event.id))
          .map(netCollapseGroupKey),
      );
      candidates = candidates.filter((event) =>
        representedGroups.has(netCollapseGroupKey(event)),
      );
    }
    this.applyDelivery({ ...plan, candidates });
    return plan.claim;
  }

  /**
   * Drop a reservation, returning uncommitted monitor claims and unconsumed
   * post offers to pending. Unknown and expired reservations are a no-op.
   */
  releaseDelivery(reservationId: string): void {
    const plan = this.reservations.remove(reservationId);
    // Refresh the hook-state projection so the released rows are advertised as
    // pending again immediately (they returned to the hook path) — the mirror of
    // the refresh `reserveDelivery` does when the lease is taken (issue #300).
    if (plan) this.refreshHookStateAfterCommit(plan.sessionId);
  }

  /**
   * Pending events (never claimed or expired) for a session's decision, MINUS any
   * currently leased by an outstanding reservation (006 §4, issue #300). Leased
   * rows are hidden from the claim decision so a concurrent hook claim does not
   * surface an event the channel is mid-surfacing (cross-transport dedup, 006
   * §4.5). A released/expired lease restores them on the next call.
   */
  private pendingForClaim(
    sessionId: string,
    urgency?: Urgency,
    workspacePath?: string,
  ): MonitorEventRecord[] {
    const pending = this.store.pendingEventsForSession(
      sessionId,
      urgency,
      workspacePath,
    );
    const reserved = this.reservations.reservedEventIds(sessionId);
    if (reserved.size === 0) return pending;
    return pending.filter((event) => !reserved.has(event.id));
  }

  /**
   * A normal reminder may coalesce independent work, but cannot move the net
   * endpoint beyond a high version this delivery can render. Older normal
   * intermediates may fold into a rendered high endpoint; a newer normal
   * endpoint must stay pending rather than suppress that high version and
   * advance its cursor to unseen content. Full group keys preserve independence
   * across monitors and workspaces, and persisted order resolves equal times.
   */
  private normalPendingForClaim(
    sessionId: string,
    highCandidates: MonitorEventRecord[],
  ): MonitorEventRecord[] {
    const normalPending = this.pendingForClaim(sessionId, 'normal');
    if (normalPending.length === 0 || highCandidates.length === 0) {
      return normalPending;
    }
    const highKeys = new Set(highCandidates.map(netCollapseGroupKey));
    const candidateIds = new Set(
      [...highCandidates, ...normalPending].map((event) => event.id),
    );
    // Concatenating urgency bands loses materialization order at equal times.
    // Read their union in canonical store order before computing endpoints.
    const ordered = this.store
      .pendingEventsForSession(sessionId)
      .filter((event) => candidateIds.has(event.id));
    const conflictingKeys = new Set(
      computeNetCollapseView(ordered)
        .delivered.filter(
          (event) =>
            event.urgency === 'normal' &&
            highKeys.has(netCollapseGroupKey(event)),
        )
        .map(netCollapseGroupKey),
    );
    return normalPending.filter(
      (event) => !conflictingKeys.has(netCollapseGroupKey(event)),
    );
  }

  /**
   * The count of a band's pending (unclaimed) events that are currently held
   * out of {@link pendingForClaim} because they are LEASED by an outstanding
   * reservation (006 §4, issue #300; PR #445 review round 10) — i.e. an
   * in-flight channel push is mid-surfacing them, not a durable claim. Callers
   * that explain WHY a coalesced reminder is held (`monitor explain`,
   * {@link diagnoseHookDelivery}) need this split out from truly-claimed rows:
   * a lease resolves itself (commit → claimed, or release/expiry → pending
   * again) and must never be presented as something an `events ack` can or
   * should clear.
   */
  private leasedPendingCount(
    sessionId: string,
    urgency?: Urgency,
    workspacePath?: string,
  ): number {
    const reserved = this.reservations.reservedEventIds(sessionId);
    if (reserved.size === 0) return 0;
    return this.store
      .pendingEventsForSession(sessionId, urgency, workspacePath)
      .filter((event) => reserved.has(event.id)).length;
  }

  /**
   * Decide the pending delivery for a session at a lifecycle point WITHOUT
   * mutating the store. Reads pending sets through {@link pendingForClaim} so
   * leased rows are excluded, and renders selected endpoints from the pure
   * {@link computeNetCollapseView} decision. Only represented groups enter the
   * candidate set persisted by a commit; caps and urgency eligibility cannot
   * widen that set after rendering. The rendered claim and its selected rows
   * remain one decision for both immediate claims and reservations;
   * {@link applyDelivery} persists that decision after surfacing.
   */
  private decideDelivery(
    sessionId: string,
    lifecycle: DeliveryLifecycle,
    maxEvents?: number,
    now = new Date(),
    eventIds?: readonly string[],
    includeDirectPosts = true,
  ): DeliveryDecision | null {
    const unreadHigh = this.store.unreadEventsForSession(sessionId, 'high');
    const unreadCounts = {
      low: this.store.unreadEventsForSession(sessionId, 'low').length,
      normal: this.store.unreadEventsForSession(sessionId, 'normal').length,
      high: includeDirectPosts
        ? unreadHigh.length
        : unreadHigh.filter((event) => event.monitorId !== POST_MONITOR_ID)
            .length,
    };
    const sessionUnreadCounts = {
      ...unreadCounts,
      total: unreadCounts.low + unreadCounts.normal + unreadCounts.high,
    };

    if (lifecycle === 'turn-interruptible') {
      const pendingHigh = this.pendingForClaim(sessionId, 'high');
      const highUnread = includeDirectPosts
        ? pendingHigh
        : pendingHigh.filter((event) => event.monitorId !== POST_MONITOR_ID);
      const settledHigh = highUnread.filter((event) =>
        isSettledHigh(event, now.getTime()),
      );

      // Cross-monitor coalescing window (issue #441): computed up front so a
      // normal-urgency reminder that is ALSO due this call can be folded into
      // a settled-high delivery below, instead of preempted to a SEPARATE,
      // later turn-interruptible call. Two monitors watching overlapping
      // state (e.g. a high-urgency label monitor and a normal-urgency
      // review-queue monitor both firing off the same underlying change)
      // previously interrupted the session twice for one action; this makes
      // it one batch when both land in the same settle window. Previously
      // surfaced rows remain unread but never block fresh pending work.
      const normalPending = this.normalPendingForClaim(sessionId, settledHigh);
      const normalReminderDue =
        normalPending.length > 0 &&
        this.leasedPendingCount(sessionId, 'normal') === 0;

      if (settledHigh.length > 0) {
        // Per-recipient `net` collapse (G10 PR-B, 002 §1.1.7): deliver only the
        // newest event per object for a `net` monitor; the older intermediates
        // are folded away and (at apply time) recorded claimed-but-suppressed.
        // The decision is the pure {@link computeNetCollapseView}; the mutating
        // collapse runs only in {@link applyDelivery} over the surfaced groups.
        const { delivered } = computeNetCollapseView(settledHigh);
        const selected = eventIds === undefined ? undefined : new Set(eventIds);
        const representatives = selected
          ? delivered.filter((event) => selected.has(event.id))
          : delivered;
        if (representatives.length === 0) return null;

        // Cap the surfaced set to what a length-bounded transport asked for
        // (issue #299). We CLAIM only the events actually rendered, never the
        // truncated-away remainder — so a session with more pending high-urgency
        // work than fits in one context injection keeps re-delivering the rest
        // at each subsequent context event instead of silently losing it.
        const limit =
          maxEvents === undefined
            ? representatives.length
            : Math.min(representatives.length, Math.max(1, maxEvents));
        const surfacedReps = representatives.slice(0, limit);

        // Restrict the surfaced set to ONLY the surfaced groups — each surfaced
        // representative's full set of settled events (the representative plus
        // that object's older intermediates). Deferred groups are excluded
        // entirely, so nothing about them is re-anchored, suppressed, or claimed
        // at apply time; they re-deliver intact next context event.
        const surfacedKeys = new Set(surfacedReps.map(netCollapseGroupKey));
        const surfacedCandidates = settledHigh.filter((event) =>
          surfacedKeys.has(netCollapseGroupKey(event)),
        );

        // The delivered subset — identical to what the mutating collapse would
        // return (its return value IS `computeNetCollapseView(...).delivered`).
        // Rendering from this pure view keeps decide side-effect-free while
        // producing the same content the eventual claim surfaces.
        const surfacedHigh = surfacedReps;

        const surfacedIds = surfacedHigh.map((event) => event.id);
        const digests = this.store.interpretDigestsForSession(
          sessionId,
          surfacedIds,
        );
        const renderedDiffs = this.store.deliveryDiffs(
          sessionId,
          surfacedCandidates,
        );
        const newerEvents = this.newerEvents(sessionId, surfacedIds);
        const highMessage = summarizeEvents(
          surfacedHigh.map((event) => ({
            title: event.title,
            summary: recipientSummary(event, digests),
            newer: newerEvents.get(event.id)?.summary,
          })),
        );
        // Coalesce a due normal reminder into THIS delivery (see the
        // `normalReminderDue` comment above). The `events` array still
        // carries only the high-urgency summaries — each retains its own
        // `urgency: 'high'` (never downgraded) and the normal events stay
        // undetailed exactly as a pure normal reminder would render them
        // (never escalated into full event summaries) — only the batch's
        // candidate set and message grow to include the coalesced reminder.
        return {
          sessionId,
          candidates: normalReminderDue
            ? [...surfacedCandidates, ...normalPending]
            : surfacedCandidates,
          renderedDiffs,
          isRecap: false,
          claim: {
            sessionId,
            lifecycle,
            mode: 'delivery',
            urgency: 'high',
            unreadCounts: sessionUnreadCounts,
            message: normalReminderDue
              ? `${highMessage}${COALESCED_NORMAL_SUFFIX}`
              : highMessage,
            events: surfacedHigh.map((event) =>
              toDeliveryEventSummary(
                event,
                digests,
                renderedDiffs,
                newerEvents,
              ),
            ),
            // Surfaced separately from `message` (PR #456 review finding 2):
            // `events` and `message` carry no representation of the coalesced
            // reminder that a bounded (events-rendering) transport would
            // notice on its own — see the field's own doc comment
            // (`types.ts`) for why this must be rendered explicitly.
            ...(normalReminderDue
              ? {
                  coalescedReminder: reminderMessage(),
                  coalescedNormalCount: normalPending.length,
                }
              : {}),
          },
        };
      }

      // A normal reminder must NOT fire standalone while high-urgency work is
      // still pending and unsettled (PR #456 review finding 1): with `settledHigh`
      // empty above but `highUnread` non-empty, firing the normal reminder here
      // preempts this turn, and the high batch only surfaces on a LATER
      // turn-interruptible call once it settles — the exact two-interrupt
      // failure #441 set out to fix, just shifted from (normal-then-high) to
      // (normal-now, high-later) instead of eliminated. Hold the reminder
      // until there is no genuinely pending high-urgency work at all; once the
      // pending high event settles, the branch above coalesces this SAME due
      // reminder into it in one call.
      if (normalReminderDue && highUnread.length === 0) {
        return {
          sessionId,
          candidates: normalPending,
          renderedDiffs: new Map(),
          isRecap: false,
          claim: {
            sessionId,
            lifecycle,
            mode: 'delivery',
            urgency: 'normal',
            unreadCounts: sessionUnreadCounts,
            message: reminderMessage(),
            events: [],
          },
        };
      }

      return null;
    }

    const lowUnread = this.pendingForClaim(sessionId, 'low');
    const shouldSendLow =
      lowUnread.length > 0 && this.leasedPendingCount(sessionId, 'low') === 0;

    if (lifecycle === 'turn-idle' && shouldSendLow) {
      return {
        sessionId,
        candidates: lowUnread,
        renderedDiffs: new Map(),
        isRecap: false,
        claim: {
          sessionId,
          lifecycle,
          mode: 'delivery',
          urgency: 'low',
          unreadCounts: sessionUnreadCounts,
          message: reminderMessage(),
          events: [],
        },
      };
    }

    if (lifecycle === 'post-compact') {
      // Put eligible posts first so both the event cap and the renderer's
      // character cap leave room for an offer. Keep their oldest-first order.
      const pendingPosts = includeDirectPosts
        ? this.pendingForClaim(sessionId, 'high').filter(
            (event) => event.monitorId === POST_MONITOR_ID,
          )
        : [];
      const unreadMonitors = this.store
        .unreadEventsForSession(sessionId)
        .filter((event) => event.monitorId !== POST_MONITOR_ID);
      if (pendingPosts.length === 0 && unreadMonitors.length === 0) return null;
      const unread = [...pendingPosts, ...unreadMonitors];
      const recapSlice = pendingPosts.slice(0, MAX_RECAP_EVENTS);
      const monitorSlots = MAX_RECAP_EVENTS - recapSlice.length;
      if (monitorSlots > 0) {
        // Collapse the full set before choosing the newest monitor groups.
        const deliveredMonitors =
          computeNetCollapseView(unreadMonitors).delivered;
        recapSlice.push(...deliveredMonitors.slice(-monitorSlots));
      }
      const recapKeys = new Set(recapSlice.map(netCollapseGroupKey));
      const recapCandidates = unread.filter((event) =>
        recapKeys.has(netCollapseGroupKey(event)),
      );
      const recapIds = recapSlice.map((event) => event.id);
      const digests = this.store.interpretDigestsForSession(
        sessionId,
        recapIds,
      );
      const renderedDiffs = this.store.deliveryDiffs(
        sessionId,
        recapCandidates,
      );
      const newerEvents = this.newerEvents(sessionId, recapIds);
      const message = [
        'Recap of recent AgentMon activity since your last recap:',
        summarizeEvents(
          recapSlice.map((event) => ({
            title: event.title,
            summary: recipientSummary(event, digests),
            newer: newerEvents.get(event.id)?.summary,
          })),
        ),
        `Run \`${fullHistoryCommand(sessionId)}\` for recent history.`,
        `Run \`${unreadDetailsCommand(sessionId)}\` for unread details.`,
      ].join('\n');
      return {
        sessionId,
        candidates: recapCandidates,
        renderedDiffs,
        isRecap: true,
        claim: {
          sessionId,
          lifecycle,
          mode: 'recap',
          unreadCounts: sessionUnreadCounts,
          message,
          events: recapSlice.map((event) =>
            toDeliveryEventSummary(event, digests, renderedDiffs, newerEvents),
          ),
        },
      };
    }

    return null;
  }

  /** What a delivery must say about later events of the objects it shows (002 §9.5). */
  private newerEvents(
    sessionId: string,
    eventIds: readonly string[],
  ): Map<string, DeliveryNewerEvent> {
    return new Map(
      [...this.store.newerObjectEvents(sessionId, eventIds)].map(
        ([shownId, { eventId, text }]) => [
          shownId,
          { eventId, summary: newerEventSummary(text) },
        ],
      ),
    );
  }

  /** Preview the delivery for the route's eligibility without leasing rows (006 §2.2). */
  previewDelivery(
    sessionId: string,
    lifecycle: DeliveryLifecycle,
    includeDirectPosts = true,
    options?: { touchSessionWhenIdle?: boolean },
  ): DeliveryClaim | null {
    const claim =
      this.decideDelivery(
        sessionId,
        lifecycle,
        undefined,
        this.deliveryDecisionNow(),
        undefined,
        includeDirectPosts,
      )?.claim ?? null;
    if (!claim && options?.touchSessionWhenIdle)
      this.store.touchSession(sessionId);
    return claim;
  }

  /**
   * Persist the mutation a {@link DeliveryDecision} deferred (issue #300): the
   * per-recipient `net` collapse (persist the rendered deltas + record
   * net-suppression for the intermediates) over the full candidate set, then mark
   * that set claimed (`first_notified_at` = "was surfaced", BP2 — NOT
   * acknowledged), advance the recap cursor for a recap, and end resurfacing
   * for a presented truncated post in the same transaction.
   * Called by {@link claimDelivery} immediately and by {@link commitDelivery}
   * after a successful surface. The decision already rendered from the pure
   * collapse view, so this ignores `collapseNetForClaim`'s return.
   */
  private applyDelivery(decision: {
    sessionId: string;
    candidates: MonitorEventRecord[];
    renderedDiffs: ReadonlyMap<string, string | null>;
    isRecap: boolean;
    claim: DeliveryClaim;
    /** Presentation consumed this post's offer and makes later offers unnecessary. */
    truncatedPostId?: string;
  }): void {
    const { sessionId, candidates, claim, truncatedPostId } = decision;
    runRuntimeTransaction(this.store, () => {
      if (truncatedPostId !== undefined) {
        this.store.endPostResurfacing(sessionId, truncatedPostId);
      }
      // A retraction can remove events while their delivery is reserved; the
      // rest of the delivery was still surfaced.
      const retained = this.store.retainedEventIds(
        candidates.map((event) => event.id),
      );
      // Without the endpoint that was rendered, the older events of its `net`
      // group were never shown, so the whole group stays pending.
      const lostGroups = new Set(
        candidates
          .filter(
            (event) =>
              decision.renderedDiffs.has(event.id) && !retained.has(event.id),
          )
          .map(netCollapseGroupKey),
      );
      const stored = candidates.filter(
        (event) =>
          retained.has(event.id) && !lostGroups.has(netCollapseGroupKey(event)),
      );
      this.store.collapseNetForClaim(sessionId, stored, decision.renderedDiffs);
      this.store.markClaimed(
        sessionId,
        stored.map((event) => event.id),
        claim.lifecycle,
      );
      if (decision.isRecap) this.store.updateSessionRecap(sessionId);
    });
    // Hook state is a derived file and cannot participate in the database transaction.
    this.refreshHookStateAfterCommit(sessionId);
  }

  /**
   * Non-mutating preview of the settled high-urgency events a
   * `turn-interruptible` {@link claimDelivery} WOULD surface right now, in
   * delivery order (issue #299). A length-bounded transport (the hook-deliver
   * transport, 006 §5.1) calls this FIRST to size how many whole event blocks
   * fit under its context cap, then passes that count back as `claimDelivery`'s
   * `maxEvents` so it claims exactly the events it renders. Returns `[]` when no
   * settled high delivery is pending (the caller then falls through to an
   * ordinary claim for the reminder / low path). Reads only — it never claims,
   * suppresses, re-anchors a delta, or refreshes hook state (contrast
   * {@link claimDelivery}), so previewing does not consume a delivery.
   */
  previewSettledHighDelivery(sessionId: string): DeliveryEventSummary[] {
    const now = this.deliveryDecisionNow();
    // Exclude rows leased by an outstanding reservation (issue #300) so the
    // hook transport sizes and claims exactly what a real claim would decide —
    // never an event the channel is mid-surfacing.
    const highUnread = this.pendingForClaim(sessionId, 'high');
    const settledHigh = highUnread.filter((event) =>
      isSettledHigh(event, now.getTime()),
    );
    if (settledHigh.length === 0) return [];
    // Same pure collapse DECISION the claim uses, so the previewed set is exactly
    // what a full claim would surface — only without persisting the collapse.
    const { delivered } = computeNetCollapseView(settledHigh);
    const deliveredIds = delivered.map((event) => event.id);
    const digests = this.store.interpretDigestsForSession(
      sessionId,
      deliveredIds,
    );
    const renderedDiffs = this.store.deliveryDiffs(sessionId, settledHigh);
    const newerEvents = this.newerEvents(sessionId, deliveredIds);
    return delivered.map((event) =>
      toDeliveryEventSummary(event, digests, renderedDiffs, newerEvents),
    );
  }

  /**
   * Non-mutating preview of the coalesced normal-urgency reminder text a
   * `turn-interruptible` {@link claimDelivery} WOULD append to a settled-high
   * delivery right now (issue #441 cross-monitor coalescing; PR #456 review
   * finding 4). Mirrors the EXACT `normalReminderDue` check `decideDelivery`
   * uses in its settled-high branch, so this agrees byte-for-byte with what
   * the eventual claim's `coalescedReminder` field will carry.
   *
   * A length-bounded transport MUST call this alongside
   * {@link previewSettledHighDelivery} BEFORE sizing how many whole
   * high-urgency event blocks fit: the reminder text is appended AFTER the
   * packed blocks (see `renderHookDelivery`/`renderChannelEvent`), so sizing
   * against the event blocks alone — without reserving room for this text —
   * risks a claim that fits its events but overflows once the coalesced
   * reminder is appended, or truncates the reminder away (both a 006 §5.5
   * claimed-but-unrendered violation). Returns `undefined` when no reminder
   * would be coalesced right now (nothing pending/due, or no settled
   * high-urgency work to coalesce it into). Reads only — never claims,
   * suppresses, or refreshes hook state.
   */
  previewCoalescedReminder(sessionId: string): string | undefined {
    const now = this.deliveryDecisionNow();
    const highUnread = this.pendingForClaim(sessionId, 'high');
    const settledHigh = highUnread.filter((event) =>
      isSettledHigh(event, now.getTime()),
    );
    if (settledHigh.length === 0) return undefined;

    const normalPending = this.normalPendingForClaim(sessionId, settledHigh);
    const normalReminderDue =
      normalPending.length > 0 &&
      this.leasedPendingCount(sessionId, 'normal') === 0;
    return normalReminderDue ? reminderMessage() : undefined;
  }

  /**
   * Non-mutating diagnosis of why a `claimDelivery(sessionId, lifecycle)` call
   * would (or would not) surface anything right now (issue #334). Reads only —
   * it never claims, suppresses, re-anchors a delta, or refreshes hook state
   * (contrast {@link claimDelivery}) — so diagnosing never consumes a delivery.
   *
   * Mirrors the delivery policy: high work can hold a fresh normal reminder
   * until its settle window ends; a live reservation temporarily holds the
   * same urgency band. Claimed rows are reported only when no fresh work is
   * pending. They remain unread, but do not hold newer observations hostage to
   * acknowledgment. The post-compact recap still re-shows unread work.
   * When provided, workspacePath restricts diagnostic evidence to that workspace
   * and global events; omission retains the session-wide view.
   */
  diagnoseHookDelivery(
    sessionId: string,
    lifecycle: DeliveryLifecycle,
    workspacePath?: string,
  ): HookDeliveryDiagnosis {
    const now = this.deliveryDecisionNow();
    const unreadLow = this.store.unreadEventsForSession(
      sessionId,
      'low',
      workspacePath,
    );
    const unreadNormal = this.store.unreadEventsForSession(
      sessionId,
      'normal',
      workspacePath,
    );
    const unreadCounts = {
      low: unreadLow.length,
      normal: unreadNormal.length,
      high: this.store.unreadEventsForSession(sessionId, 'high', workspacePath)
        .length,
    };
    const sessionUnreadCounts = {
      ...unreadCounts,
      total: unreadCounts.low + unreadCounts.normal + unreadCounts.high,
    };

    // The ids actually holding a band's coalesced reminder back: unread MINUS
    // pending (unclaimed), i.e. the claimed ones. Computed here rather than in
    // the pure classifier so `doctor`'s remediation can acknowledge exactly
    // these rows instead of every unread event on the session (issue #425
    // review, round 6) — acknowledging unrelated, never-surfaced work would be
    // a different bug in the opposite direction.
    const claimedIds = (
      unread: readonly { id: string }[],
      pending: readonly { id: string }[],
    ): string[] => {
      const pendingIds = new Set(pending.map((event) => event.id));
      return unread
        .filter((event) => !pendingIds.has(event.id))
        .map((event) => event.id);
    };

    const holds: HookDeliveryHold[] = [];
    if (lifecycle === 'turn-interruptible') {
      // Lease-aware (issue #300): exclude rows reserved by an in-flight channel
      // push so this diagnosis matches what a real claim would surface.
      const pendingHigh = this.pendingForClaim(
        sessionId,
        'high',
        workspacePath,
      );
      const settledHighCount = pendingHigh.filter((event) =>
        isSettledHigh(event, now.getTime()),
      ).length;
      if (settledHighCount === 0) {
        const settleHold = classifySettleWindowHold(
          pendingHigh.map((event) => new Date(latestEventObservationMs(event))),
          unreadCounts.high,
          now,
          DEFAULT_HIGH_URGENCY_SETTLE_MS,
        );
        if (settleHold) holds.push(settleHold);
      }
      const pendingNormal = this.pendingForClaim(
        sessionId,
        'normal',
        workspacePath,
      );
      const leasedNormal = this.leasedPendingCount(
        sessionId,
        'normal',
        workspacePath,
      );
      // Claimed-ids must be derived from the store's actually-claimed set
      // (`pendingEventsForSession`, unaffected by an in-flight channel lease),
      // not from `pendingForClaim` (lease-filtered): a reserved event is unread
      // and unclaimed — `claimDelivery` has not run for it — so treating it as
      // "claimed" here would let the scoped-ack remediation acknowledge a
      // never-surfaced event, making it permanently unclaimable once the
      // reservation later releases. The separate `leasedCount` lets the
      // classifier tell a pure in-flight lease (reserved-in-flight, never ack)
      // apart from a real claim.
      const unclaimedNormal = this.store.pendingEventsForSession(
        sessionId,
        'normal',
        workspacePath,
      );
      // A due normal reminder waits only for a concurrent high settle window.
      // A reservation instead explains its own temporary hold; claimed rows
      // cannot block fresh pending work, regardless of other urgency bands.
      const normalHold =
        classifyCoalescingWithheldHold(
          unreadCounts.normal,
          pendingNormal.length,
          pendingHigh.length,
          settledHighCount,
          leasedNormal,
        ) ??
        classifyReminderHold(
          'normal',
          unreadCounts.normal,
          pendingNormal.length,
          claimedIds(unreadNormal, unclaimedNormal),
          leasedNormal,
        );
      if (normalHold) holds.push(normalHold);
    } else if (lifecycle === 'turn-idle') {
      const pendingLow = this.pendingForClaim(sessionId, 'low', workspacePath);
      const leasedLow = this.leasedPendingCount(
        sessionId,
        'low',
        workspacePath,
      );
      // See the `normal` branch above: claimed-ids must come from the
      // lease-unaware store set, not the lease-filtered `pendingForClaim`,
      // and the lease count is threaded separately so a pure lease reads as
      // reserved-in-flight rather than a claim.
      const unclaimedLow = this.store.pendingEventsForSession(
        sessionId,
        'low',
        workspacePath,
      );
      const lowHold = classifyReminderHold(
        'low',
        unreadCounts.low,
        pendingLow.length,
        claimedIds(unreadLow, unclaimedLow),
        leasedLow,
      );
      if (lowHold) holds.push(lowHold);
    }

    return {
      sessionId,
      lifecycle,
      unreadCounts: sessionUnreadCounts,
      holds,
    };
  }

  async tick(
    monitorsDir: string,
    workspacePath = monitorsDir,
    options: RuntimeTickOptions = {},
  ): Promise<RuntimeTickResult> {
    const result = await this.scanDefinitions(monitorsDir, workspacePath);
    const now = new Date();
    const acc: TickAccumulator = {
      evaluated: [],
      emittedEventIds: [],
      erroredObservations: [],
      skippedMonitors: [],
      force: options.force === true,
    };

    const invalidCadencePaths = new Set<string>();
    // Every file the scan rejected is a monitor this tick does not run, so
    // each one is reported (002 §2.5). A file whose id another monitor file also
    // claims (`foo.md` beside `foo/MONITOR.md`) is labelled by its path.
    const idClaims = new Map<string, number>();
    for (const filePath of [
      ...result.monitors.map(({ monitor }) => monitor.filePath),
      ...result.errors.map((error) => error.filePath),
    ]) {
      const id = monitorIdFromPath(filePath);
      idClaims.set(id, (idClaims.get(id) ?? 0) + 1);
    }
    for (const { filePath, error } of result.errors) {
      // Only an invalid cadence also retires a live watcher below.
      if (/(?:^|; )cadence(?:[.:])/.test(error)) {
        invalidCadencePaths.add(filePath);
      }
      const id = monitorIdFromPath(filePath);
      acc.skippedMonitors.push({
        monitorId:
          (idClaims.get(id) ?? 0) > 1
            ? path.relative(path.resolve(monitorsDir), filePath)
            : id,
        validationError: error,
      });
    }
    for (const [controller, scope] of this.watchControllers) {
      if (scope.workspacePath !== workspacePath || controller.signal.aborted)
        continue;
      const currentPath = this.admission.currentPath(scope) ?? scope.filePath;
      if (
        invalidCadencePaths.has(currentPath) ||
        (!result.monitors.some(
          ({ monitor }) => monitor.id === scope.monitorId,
        ) &&
          (await this.statDefinition(currentPath, workspacePath)) ===
            'absent' &&
          (this.admission.currentPath(scope) ?? scope.filePath) === currentPath)
      ) {
        controller.abort();
        this.admission.retire(scope, scope.identity);
      }
    }
    this.assertNoDuplicateIds(result, monitorsDir);

    // Session liveness (002 §6.2–§6.3): before evaluating anything, retire
    // stale unverifiable sessions and expired suspensions, and suspend sessions
    // whose verified host process is gone, so their watches never observe below.
    const blockedOwners = await this.sweepSessionLiveness(now, workspacePath);
    // Verify artifacts whose owner ended without a recorded cleanup gain it
    // before any observation or held work is admitted (002 §2.8, issue #562).
    this.reconcileVerifyArtifacts(now, workspacePath);

    await this.reportBlockedNotifyStates(result, workspacePath, acc);
    // The workspace scan already reports local corruption. A global owner can
    // also have a damaged row in another scope, which blocked its retirement here.
    for (const error of blockedOwners.values()) {
      this.recordInvalidNotifyState(acc, error);
    }

    // Monitors are admitted independently (002 §2.1): each evaluation is its own
    // job, so a source that waits for its timeout holds one slot, not the tick.
    const jobs: ((own: TickAccumulator) => Promise<void>)[] = [];
    for (const parsed of result.monitors) {
      jobs.push((own) =>
        this.evaluateDiscoveredMonitor(parsed.monitor, workspacePath, own),
      );
    }
    // Ephemeral monitors (agent-declared, session-scoped) flow the IDENTICAL
    // pipeline (007 §4.6, AP7). Only monitors whose declaring session is still
    // active are returned.
    for (const record of this.store.listActiveEphemeralMonitors(
      workspacePath,
    )) {
      if (blockedOwners.has(record.sessionId)) continue;
      jobs.push((own) =>
        this.evaluateEphemeralRecord(record, workspacePath, own),
      );
    }
    jobs.push((own) =>
      this.drainRetiredEphemeralWork(new Date(), workspacePath, own),
    );
    await this.runTickJobs(jobs, workspacePath, acc);

    // Object-event suppression sweep (issue #414): retract any events whose key
    // is under an active tombstone — crucially a scratch file's deletion event,
    // materialized above in THIS tick, is erased before the tick returns (so no
    // later session ever claims it) — then purge expired tombstones. Runs after
    // evaluation but before session refresh so the refresh reflects the removals.
    this.publishTickWork(workspacePath);

    return {
      evaluatedMonitors: acc.evaluated,
      emittedEventIds: acc.emittedEventIds,
      erroredObservations: acc.erroredObservations,
      skippedMonitors: acc.skippedMonitors,
    };
  }

  /**
   * Run a tick's jobs, at most {@link maxConcurrentEvaluations} at a time,
   * and merge their results in job order, so the tick result does not depend on
   * which source answered first. A job that emitted is published at once rather
   * than when the slowest job ends. A thrown error starts no further job; the
   * jobs already running finish before the tick rejects.
   */
  private async runTickJobs(
    jobs: readonly ((own: TickAccumulator) => Promise<void>)[],
    workspacePath: string,
    acc: TickAccumulator,
  ): Promise<void> {
    const results = jobs.map(
      (): TickAccumulator => ({
        evaluated: [],
        emittedEventIds: [],
        erroredObservations: [],
        skippedMonitors: [],
        force: acc.force,
      }),
    );
    const failures: { index: number; error: unknown }[] = [];
    const queue = jobs.entries();
    const work = async () => {
      for (const [index, job] of queue) {
        const own = results[index];
        if (!own) return;
        try {
          await job(own);
          if (own.emittedEventIds.length > 0)
            this.publishTickWork(workspacePath);
        } catch (error) {
          failures.push({ index, error });
        }
        if (failures.length > 0) return;
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(maxConcurrentEvaluations, jobs.length) },
        work,
      ),
    );
    const [first] = failures.sort((a, b) => a.index - b.index);
    if (first) throw first.error;
    const reported = [...acc.erroredObservations];
    for (const own of results) {
      acc.evaluated.push(...own.evaluated);
      acc.emittedEventIds.push(...own.emittedEventIds);
      acc.skippedMonitors.push(...own.skippedMonitors);
      for (const entry of own.erroredObservations) {
        // The workspace scan can already have reported the same unreadable state.
        if (
          !reported.some(
            ({ monitorId, message }) =>
              monitorId === entry.monitorId && message === entry.message,
          )
        )
          acc.erroredObservations.push(entry);
      }
    }
  }

  /** Apply suppressions, then expose committed work to the workspace's sessions. */
  private publishTickWork(workspacePath: string): void {
    this.applyObjectSuppressions(new Date(), workspacePath);
    this.refreshWorkspaceSessions(workspacePath);
  }

  /**
   * Evaluate one directory-authored monitor. One with an unknown source is
   * skipped and reported.
   */
  private async evaluateDiscoveredMonitor(
    discovered: MonitorDefinition,
    workspacePath: string,
    acc: TickAccumulator,
  ): Promise<void> {
    try {
      const read = this.readCurrentNotifyDefinition(
        discovered.id,
        workspacePath,
        discovered.filePath,
      );
      const monitor = this.revalidateDiscoveredMonitor(
        discovered,
        workspacePath,
        acc,
        read instanceof Promise ? await read : read,
      );
      if (!monitor) return;
      const sourceName = monitor.frontmatter.watch.type;
      const source = this.registry.get(sourceName);
      if (!source) {
        // Source resolution is an admission boundary even without held work.
        // A live watcher can create its first hold while an earlier scope awaits.
        this.admission.block(
          { workspacePath, monitorId: monitor.id },
          monitor.filePath,
        );
        acc.skippedMonitors.push({
          monitorId: monitor.id,
          validationError: `unknown source "${sourceName}"`,
        });
        if (this.hasCurrentNotifyHold(monitor.id, workspacePath)) {
          this.reportNotifyEditFailure(
            monitor.id,
            workspacePath,
            sourceName,
            `Notify edit blocked: unknown source "${sourceName}"; accepted holds retained.`,
            acc,
          );
        }
        return;
      }
      // The clock is read here, not at the start of the tick: this job can have
      // waited for a slot, and a stale time would miss a rollup window.
      await this.evaluateMonitorOnTick(
        monitor,
        source,
        new Date(),
        workspacePath,
        acc,
      );
    } catch (error) {
      if (!(error instanceof InvalidNotifyStateError)) throw error;
      this.recordInvalidNotifyState(acc, error);
    }
  }

  /**
   * Evaluate one ephemeral monitor: rebuild it into a MonitorDefinition and run
   * it through the SAME `evaluateMonitorOnTick`, threading its declaring session
   * id so materialized events project ONLY to that session (007 §4.6 isolation).
   *
   * A single bad ephemeral record must never abort the tick for every other
   * session's monitors. Unlike a scanned monitor, an ephemeral monitor cannot be
   * edited, so any failure resolving its source or rebuilding its definition is
   * recorded as errored and skipped.
   */
  private async evaluateEphemeralRecord(
    record: EphemeralMonitorRecord,
    workspacePath: string,
    acc: TickAccumulator,
  ): Promise<void> {
    try {
      const source = this.registry.get(record.sourceName);
      if (!source) {
        acc.erroredObservations.push({
          monitorId: record.id,
          message: `references unknown source "${record.sourceName}".`,
        });
        return;
      }
      await this.evaluateMonitorOnTick(
        this.ephemeralRecordToMonitor(record),
        source,
        new Date(),
        workspacePath,
        acc,
        record.sessionId,
      );
    } catch (error) {
      if (error instanceof InvalidNotifyStateError) {
        this.recordInvalidNotifyState(acc, error);
        return;
      }
      acc.erroredObservations.push({
        monitorId: record.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The persistent monitors that have no first observation yet (002 §2.10):
   * until one is recorded, a change to the watched target becomes part of the
   * baseline and is never reported. `pending` monitors are still to be
   * observed; `failed` ones were attempted and recorded an error.
   *
   * A monitor that the runtime cannot baseline promptly is in neither list: an
   * unregistered source or rejected watch scope is never observed, a cron cadence observes only in
   * its own minute, and a push watcher yields when its source chooses.
   * Ephemeral monitors are not listed. Read-only.
   */
  async pendingBaselines(
    monitorsDir: string,
    workspacePath = monitorsDir,
  ): Promise<{ pending: string[]; failed: string[] }> {
    const result = await this.scanDefinitions(monitorsDir, workspacePath);
    this.assertNoDuplicateIds(result, monitorsDir);
    const pending: string[] = [];
    const failed: string[] = [];
    for (const { monitor } of result.monitors) {
      const source = this.registry.get(monitor.frontmatter.watch.type);
      if (
        // Never observed; validation reports it.
        !source ||
        validateWatchScope(
          watchConfig(monitor.frontmatter.watch),
          source.scopeSchema,
          source.name,
        ).length > 0 ||
        this.cadenceForMonitor(monitor).kind === 'cron' ||
        (typeof source.watch === 'function' && source.watchMode !== 'pull')
      )
        continue;
      const [latest] = this.store.listObservationHistory({
        monitorId: monitor.id,
        workspacePath,
        limit: 1,
      });
      // Every admitted result advances this clock; a thrown error does not.
      if (
        this.store.getMonitorState(monitor.id, workspacePath).lastObservationAt
      ) {
        // An admitted result can itself report a failed run (003 §2.9), whose
        // batch row is `errored` with an `observed` count. If no run has done
        // better, there is no baseline yet.
        if (
          latest?.result === 'errored' &&
          typeof latest.observationData['observed'] === 'number' &&
          !this.store.hasUsableObservation(monitor.id, workspacePath)
        ) {
          failed.push(monitor.id);
        }
        continue;
      }
      (latest?.result === 'errored' ? failed : pending).push(monitor.id);
    }
    return { pending, failed };
  }

  /**
   * Keep attempting the retained work of retired (cancelled or reaped)
   * ephemeral monitors, which no evaluation reaches (002 §2.7). The stored
   * envelopes need no definition, source or live session. Completion stays
   * restricted to the declaring session, which receives the event unless it
   * has ended or expired (007 §4.4). A terminal row is reported once, not on
   * every tick (008 §8).
   */
  private async drainRetiredEphemeralWork(
    now: Date,
    workspacePath: string,
    acc: TickAccumulator,
  ): Promise<void> {
    for (const monitorId of this.store.materializationRetryMonitorIds(
      workspacePath,
    )) {
      if (!monitorId.startsWith(EPHEMERAL_MONITOR_ID_PREFIX)) continue;
      try {
        const declaration = this.store.findEphemeralMonitorById(monitorId);
        if (declaration?.status !== 'reaped') continue;
        const { sourceName } = declaration;
        const history = {
          monitorId,
          workspacePath,
          sourceName,
          count: 0,
        };
        try {
          const drained = await this.drainMaterializationRetries(
            monitorId,
            workspacePath,
            now,
            declaration.sessionId,
            history,
          );
          acc.emittedEventIds.push(...drained.emittedEventIds);
          if (drained.attempted) acc.evaluated.push(monitorId);
          if (drained.blocked) {
            this.recordDrainedHistory(history);
            if (
              drained.blocked.kind === 'terminal' &&
              this.isLatestError(
                monitorId,
                workspacePath,
                drained.blocked.message,
              )
            ) {
              continue;
            }
            this.reportBlockedDrain(
              monitorId,
              sourceName,
              workspacePath,
              drained.blocked,
              acc,
            );
          }
        } finally {
          this.recordDrainedHistory(history);
        }
      } catch (error) {
        acc.erroredObservations.push({
          monitorId,
          message: errorMessage(error),
        });
      }
    }
  }

  /**
   * Whether the newest history row already records this error. The history is
   * durable, so a restarted daemon does not report it again.
   */
  private isLatestError(
    monitorId: string,
    workspacePath: string,
    message: string,
  ): boolean {
    const [latest] = this.store.listObservationHistory({
      monitorId,
      workspacePath,
      limit: 1,
    });
    return (
      latest?.result === 'errored' &&
      latest.observationData['error'] === message
    );
  }

  /** Hold membership can change across source/Interpret awaits; only this scope's live state counts. */
  private hasCurrentNotifyHold(id: string, workspacePath: string): boolean {
    return hasNotifyHold(
      this.store.getMonitorState(id, workspacePath).notifyState,
    );
  }

  /**
   * Held work that a rejected current scope must protect: durable notify holds,
   * or a returned poll result retained until reconciliation succeeds. Without
   * either, a running watcher keeps ingesting under its startup snapshot and
   * the admission gate stays as it was (002 §2.0, §4.6).
   */
  private hasHeldNotifyWork(id: string, workspacePath: string): boolean {
    return (
      this.hasCurrentNotifyHold(id, workspacePath) ||
      this.admission.deferredPollIdentity({ workspacePath, monitorId: id }) !==
        undefined
    );
  }

  private scanDefinitions(
    monitorsDir: string,
    workspacePath: string,
  ): Promise<ScanResult> {
    return this.monitorFiles
      ? this.monitorFiles.scan(monitorsDir, workspacePath)
      : scanMonitors(monitorsDir);
  }

  private statDefinition(filePath: string, workspacePath: string) {
    return this.monitorFiles
      ? this.monitorFiles.stat(filePath, workspacePath)
      : localMonitorStat(filePath);
  }

  /**
   * Reread both candidate and admitted locations when they differ. Fallback
   * requires positive ENOENT or ENOTDIR evidence. Permission, I/O and lookup
   * failures leave the latest admitted location authoritative.
   */
  private readCurrentNotifyDefinition(
    id: string,
    workspacePath: string,
    candidatePath?: string,
    options: { acceptSuperseded?: boolean } = {},
  ): DefinitionRead | Promise<DefinitionRead> {
    const scope = { workspacePath, monitorId: id };
    const candidateError = (candidate: ParseOutcome | undefined) =>
      candidate?.ok && candidate.monitor.id !== id
        ? {
            ok: false as const,
            filePath: candidate.monitor.filePath,
            error: `Candidate definition does not identify monitor "${id}".`,
          }
        : undefined;
    const select = (
      candidate: ParseOutcome | undefined,
      current: ParseOutcome,
      admittedPath: string,
    ) => {
      if (current.ok && current.monitor.id !== id) {
        return {
          ok: false as const,
          filePath: admittedPath,
          error: `Current definition does not identify monitor "${id}".`,
        };
      }
      if (candidate?.ok && current.ok) {
        throw new AmbiguousNotifyDefinitionError(
          `Duplicate monitor ids: "${id}" (${candidate.monitor.filePath}, ${current.monitor.filePath}).`,
        );
      }
      return current;
    };
    const files = this.monitorFiles;
    if (!files) {
      const candidate = candidatePath
        ? parseMonitorFile(candidatePath)
        : undefined;
      const wrongId = candidateError(candidate);
      if (wrongId) return wrongId;
      const admittedPath = this.admission.currentPath(scope);
      if (!admittedPath || admittedPath === candidatePath) return candidate;
      const parsed = parseMonitorFile(admittedPath);
      const current = select(candidate, parsed, admittedPath);
      return candidate?.ok &&
        !parsed.ok &&
        localMonitorStat(admittedPath) === 'absent'
        ? candidate
        : current;
    }
    return (async () => {
      const revision = this.admission.definitionRevision(scope);
      const superseded = () =>
        !options.acceptSuperseded &&
        revision !== this.admission.definitionRevision(scope);
      const candidate = candidatePath
        ? await files.parse(candidatePath, workspacePath)
        : undefined;
      if (superseded()) return SUPERSEDED_DEFINITION;
      const wrongId = candidateError(candidate);
      if (wrongId) return wrongId;
      const admittedPath = this.admission.currentPath(scope);
      if (!admittedPath || admittedPath === candidatePath) return candidate;
      const parsed = await files.parse(admittedPath, workspacePath);
      if (superseded()) return SUPERSEDED_DEFINITION;
      const current = select(candidate, parsed, admittedPath);
      const selected =
        candidate?.ok &&
        !parsed.ok &&
        (await files.stat(admittedPath, workspacePath)) === 'absent'
          ? candidate
          : current;
      return superseded() ? SUPERSEDED_DEFINITION : selected;
    })();
  }

  /** Reject a stale or unreadable definition before reconciling policy. */
  private revalidateDiscoveredMonitor(
    discovered: MonitorDefinition,
    workspacePath: string,
    acc: TickAccumulator,
    current: DefinitionRead,
  ): MonitorDefinition | undefined {
    if (current === SUPERSEDED_DEFINITION) return undefined;
    if (current?.ok) return current.monitor;
    this.admission.block(
      { workspacePath, monitorId: discovered.id },
      current?.filePath ?? discovered.filePath,
    );
    this.reportNotifyEditFailure(
      discovered.id,
      workspacePath,
      discovered.frontmatter.watch.type,
      `Notify edit blocked: ${current?.error ?? 'monitor definition is missing or unreadable'}; accepted holds retained.`,
      acc,
    );
    return undefined;
  }

  /**
   * Resolve the definition governing accepted work, independently of scan
   * membership. Discovery supplies a candidate when present; otherwise the
   * first held envelope supplies its captured route. Both defer to the live
   * owner's current admitted path under the same relocation/ambiguity rules.
   * This read cannot open or close admission or record a diagnostic; callers
   * decide how to handle rejection after resolving the same authority.
   */
  private async readHeldNotifyDefinition(
    id: string,
    workspacePath: string,
    held: NotifyRuntimeState,
    candidatePath?: string,
    options: { acceptSuperseded?: boolean } = {},
  ): Promise<{
    captured: ReturnType<typeof capturedNotifyRoute>;
    current: DefinitionRead;
  }> {
    const captured = capturedNotifyRoute(
      held.pendingDebounce?.observations.at(0) ??
        held.pendingRollup?.observations.at(0),
    );
    const current = await this.readCurrentNotifyDefinition(
      id,
      workspacePath,
      candidatePath ?? captured.filePath,
      options,
    );
    return { captured, current };
  }

  /** Report a failed read once even when both discovery and admission see the same cell. */
  private recordInvalidNotifyState(
    acc: TickAccumulator,
    { monitorId, message }: InvalidNotifyStateError,
  ): boolean {
    if (
      acc.erroredObservations.some(
        (error) => error.monitorId === monitorId && error.message === message,
      )
    )
      return false;
    acc.erroredObservations.push({ monitorId, message });
    return true;
  }

  /** Diagnose unreadable state and accepted holds whose definition cannot be admitted. */
  private async reportBlockedNotifyStates(
    result: Awaited<ReturnType<typeof scanMonitors>>,
    workspacePath: string,
    acc: TickAccumulator,
  ): Promise<Set<string>> {
    const knownIds = new Set(
      result.monitors.map((parsed) => parsed.monitor.id),
    );
    const invalidNotifyIds = new Set<string>();
    const missingHeldStates = new Map<string, NotifyRuntimeState>();
    for (const { monitorId, state } of workspaceNotifyStates(
      this.store,
      workspacePath,
    )) {
      if (state instanceof InvalidNotifyStateError) {
        invalidNotifyIds.add(monitorId);
        this.recordInvalidNotifyState(acc, state);
      } else if (
        !knownIds.has(monitorId) &&
        !monitorId.startsWith(EPHEMERAL_MONITOR_ID_PREFIX) &&
        hasNotifyHold(state)
      ) {
        missingHeldStates.set(monitorId, state);
      }
    }
    // Missing/invalid definitions cannot cancel operational holds. Ordinary
    // definition preflight still runs for monitors with readable state.
    for (const [id, notify] of missingHeldStates) {
      // The scan itself can finish out of order with a newer discovery. A stale
      // missing/invalid result must not close that newer definition's live gate.
      const { captured, current } = await this.readHeldNotifyDefinition(
        id,
        workspacePath,
        notify,
      );
      if (current === SUPERSEDED_DEFINITION) continue;
      let reason = current?.ok ? undefined : current?.error;
      if (current?.ok) {
        const sourceName = current.monitor.frontmatter.watch.type;
        const source = this.registry.get(sourceName);
        if (!source) reason = `unknown source "${sourceName}"`;
        else {
          const errors = validateWatchScope(
            watchConfig(current.monitor.frontmatter.watch),
            source.scopeSchema,
            source.name,
          );
          if (!errors.length) continue;
          reason = `Invalid monitor definition: ${errors.join('; ')}`;
        }
      }
      const message = `Notify edit blocked: ${reason ?? 'monitor definition is missing or unreadable'}; accepted holds retained.`;
      this.admission.block(
        { workspacePath, monitorId: id },
        current?.ok
          ? current.monitor.filePath
          : (current?.filePath ?? captured.filePath),
      );
      this.reportNotifyEditFailure(
        id,
        workspacePath,
        captured.sourceName ?? 'unknown',
        message,
        acc,
      );
    }
    return invalidNotifyIds;
  }

  /**
   * Watchers paused on a terminal retry, by workspace/monitor key. A re-arm or
   * skip in this process wakes them so the watcher drains again at once
   * instead of at its next periodic recheck (002 §2.7).
   */
  private readonly retryRepairWaiters = new Map<string, Set<() => void>>();

  private wakeRetryRepairWaiters(workspacePath: string, monitorId: string) {
    const key = JSON.stringify([workspacePath, monitorId]);
    for (const wake of this.retryRepairWaiters.get(key) ?? []) wake();
  }

  /**
   * Subscribe synchronously before a host is told about terminal work. The
   * cancellable wait releases its timer, abort listener and route membership
   * on wake, deadline or teardown; cancellation also covers a throwing host.
   */
  private waitForRetryRepair(
    workspacePath: string,
    monitorId: string,
    ms: number,
    signal: AbortSignal,
  ): { done: Promise<void>; cancel: () => void } {
    const woken = new AbortController();
    const wake = () => {
      woken.abort();
    };
    if (signal.aborted) return { done: Promise.resolve(), cancel: wake };
    const key = JSON.stringify([workspacePath, monitorId]);
    const waiters = this.retryRepairWaiters.get(key) ?? new Set();
    this.retryRepairWaiters.set(key, waiters);
    waiters.add(wake);
    signal.addEventListener('abort', wake, { once: true });
    const done = abortableDelay(ms, woken.signal).finally(() => {
      signal.removeEventListener('abort', wake);
      waiters.delete(wake);
      if (waiters.size === 0) this.retryRepairWaiters.delete(key);
    });
    return { done, cancel: wake };
  }

  /** A retired declaration can have a poll on more than one workspace route. */
  private retirePollAdmissions(monitorId: string): void {
    for (const { scope, identity } of this.admission.pollsForMonitor({
      monitorId,
    })) {
      this.admission.retire(scope, identity);
    }
  }

  /** Live pacing changes cannot reload the established execution/handling snapshot. */
  private applyWatchPolicy(
    monitor: MonitorDefinition,
    current: MonitorDefinition,
  ): MonitorDefinition {
    // Only pacing/urgency follow reconciliation. Execution and handling remain
    // the established source's snapshot until it is explicitly restarted; this
    // boundary does not introduce unrelated live-definition reload behavior.
    const frontmatter = {
      ...monitor.frontmatter,
      urgency: current.frontmatter.urgency,
      urgencyMax: current.frontmatter.urgencyMax,
    };
    if (current.frontmatter.notify) {
      frontmatter.notify = current.frontmatter.notify;
    } else {
      delete frontmatter.notify;
    }
    return { ...monitor, frontmatter };
  }

  /** Report a blocked edit through existing error contracts without mutating holds. */
  private reportNotifyEditFailure(
    id: string,
    workspacePath: string,
    sourceName: string,
    message: string,
    acc: TickAccumulator,
    drainedHistory?: DrainedHistory,
  ): void {
    acc.erroredObservations.push({ monitorId: id, message });
    this.recordDrainedHistory(drainedHistory);
    this.recordErroredHistory(id, workspacePath, sourceName, message);
  }

  /**
   * Read the prerequisites and effective change for a notify edit. Reconciliation
   * calls this under its writer lock; diagnosis uses the same validation without
   * learning policy identity, draining envelopes or opening admission.
   */
  private readNotifyEdit(
    monitor: MonitorDefinition,
    notify: PolicyNotifyState,
  ): {
    key: string;
    held: StoredObservationEnvelope[];
    changed: boolean;
  } {
    const key = notifyPolicyKey(monitor);
    const held = [
      ...(notify.pendingDebounce?.observations ?? []),
      ...(notify.pendingRollup?.observations ?? []),
    ];
    for (const envelope of held) {
      // Captured semantics cannot borrow instructions or urgency from an edit.
      validateCapturedNotifyEnvelope(envelope, monitor.id);
    }
    const changed =
      held.some((envelope) => notifyPolicyKey(envelope.monitor) !== key) ||
      (notify.policyKey !== undefined &&
        !storedNotifyPolicyMatches(notify.policyKey, key));
    return { key, held, changed };
  }

  /**
   * Own the edit's deterministic write unit. Re-read under the writer lock so
   * another runtime's committed drain cannot be duplicated or overwritten by a
   * decision made from an earlier read. Event units nest as SQLite savepoints;
   * every hold and materialization write commits together or all roll back.
   */
  private reconcileNotifyEdit(
    monitor: MonitorDefinition,
    workspacePath: string,
    restrictToSessionId?: string,
  ) {
    return withStoreWriter(this.store, () => {
      const state = this.store.getMonitorState(monitor.id, workspacePath);
      const notify: PolicyNotifyState = state.notifyState;
      const { key, held, changed } = this.readNotifyEdit(monitor, notify);
      if (!changed) {
        // A successful current scan establishes future comparison identity even
        // when legacy state has only guards. Missing metadata is not an edit:
        // preserve every clock/hold and never infer an unknowable earlier policy.
        if (notify.policyKey === undefined) {
          learnNotifyPolicyIdentity(this.store, monitor.id, workspacePath, key);
        }
        return [];
      }
      // Held-emission boundary (002 §2.8, issue #562): the drain materializes
      // captured work, so a retired verify artifact is dropped here as well.
      const drained = this.withoutRetiredVerifyArtifacts(
        monitor.id,
        workspacePath,
        held,
        (envelope) => envelope.observation.objectKey,
      )
        .map(hydrateStoredObservationEnvelope)
        .sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime())
        .map((envelope) => {
          const materialized = this.materializeObservation({
            monitor: envelope.monitor,
            sourceName: envelope.monitor.frontmatter.watch.type,
            observation: envelope.observation,
            observedAt: envelope.observedAt,
            acquiredAtMs: envelope.acquiredAtMs,
            workspacePath,
            effectiveUrgency: envelope.effectiveUrgency,
            ...(restrictToSessionId !== undefined
              ? { restrictToSessionId }
              : {}),
          });
          if (!materialized) {
            throw new Error('Captured held observation cannot materialize.');
          }
          return {
            ...materialized,
            monitor: envelope.monitor,
            sessions: [...this.store.projectedSessionIdsForLastEvent()],
          };
        });
      // Suppression/window guards belong to the retired policy. They cannot
      // suppress accepted old work or the new policy's first observation.
      const nextNotify: PolicyNotifyState = { ...notify, policyKey: key };
      delete nextNotify.pendingDebounce;
      delete nextNotify.pendingRollup;
      delete nextNotify.suppressedUntil;
      delete nextNotify.rollupLastFiredMinute;
      // Pacing adoption owns notify metadata and the materialized held batch,
      // never the source's opaque baseline or its observation clock.
      commitNotifyPolicyEdit(this.store, monitor.id, workspacePath, nextNotify);
      if (drained.length)
        this.store.recordObservationHistory({
          monitorId: monitor.id,
          workspacePath,
          sourceName: monitor.frontmatter.watch.type,
          result: 'triggered',
          observationData: {
            observed: 0,
            emitted: drained.length,
            reason: 'notify-policy-edit',
          },
        });
      return drained;
    });
  }

  /**
   * Publish acceptance only after the owned edit transaction succeeds. Startup
   * and tick use this same boundary; optional Interpret remains after commit.
   * A failed attempt retains durable work and leaves a cancellable blocked gate.
   * Callers run the source-config preflight (002 §2.0) on this same definition
   * in the same synchronous turn, so an invalid scope never reaches the drain.
   */
  private async prepareNotifyPolicy(
    monitor: MonitorDefinition,
    workspacePath: string,
    acc: TickAccumulator,
    ephemeralSessionId?: string,
    drainedHistory?: DrainedHistory,
  ): Promise<boolean> {
    const scope = { workspacePath, monitorId: monitor.id };
    this.admission.block(scope, monitor.filePath);
    const sourceName = monitor.frontmatter.watch.type;

    try {
      const drained = this.reconcileNotifyEdit(
        monitor,
        workspacePath,
        ephemeralSessionId,
      );
      acc.emittedEventIds.push(...drained.map((item) => item.event.id));
      // Wake-ups resume only after this synchronous turn. Publish before
      // invoking ingestion so a reentrant Interpret edit cannot be overwritten
      // by this older preparation after the retained span's writes finish.
      const targetKey = this.targetAcquisitionKey(monitor);
      for (const [controller, owner] of this.watchControllers) {
        if (
          owner.workspacePath === workspacePath &&
          owner.monitorId === monitor.id &&
          owner.targetKey !== undefined &&
          owner.targetKey !== targetKey
        ) {
          controller.abort();
          this.admission.retire(owner, owner.identity);
        }
      }
      this.admission.open(scope, monitor);
      const identity = this.admission.deferredPollIdentity(scope);
      if (identity) {
        try {
          // Ingest performs deterministic writes synchronously before yielding.
          const resumed = this.admission.resumePoll(
            scope,
            identity,
            (pending) =>
              this.ingest(
                this.applyWatchPolicy(pending.monitor, monitor),
                pending.result.observations,
                pending.now,
                {
                  workspacePath,
                  acquiredAtMs: pending.acquiredAtMs,
                  expectedSourceState: pending.expectedSourceState,
                  precedingWork: pending.precedingWork,
                  ...(pending.result.nextState !== undefined
                    ? { nextSourceState: { value: pending.result.nextState } }
                    : {}),
                  ...(pending.result.outcome
                    ? { sourceOutcome: pending.result.outcome }
                    : {}),
                  ...runVerdict(pending.result),
                  ...(pending.ephemeralSessionId !== undefined
                    ? { ephemeralSessionId: pending.ephemeralSessionId }
                    : {}),
                  onErrored: (message) =>
                    acc.erroredObservations.push({
                      monitorId: monitor.id,
                      message,
                    }),
                  ...(drainedHistory ? { drained: drainedHistory } : {}),
                  releaseHeldDebounce: acc.force,
                },
              ),
          );
          const ingested = await resumed;
          if (ingested) {
            acc.emittedEventIds.push(...ingested.emittedEventIds);
            if (ingested.failures.length > 0) {
              acc.erroredObservations.push({
                monitorId: monitor.id,
                message: summarizeMaterializationFailures(ingested.failures),
              });
            }
          }
        } catch (error) {
          // The edit transaction already committed. A failed ordinary handoff
          // cannot restore those holds or truthfully report a blocked edit.
          this.reportNotifyEditFailure(
            monitor.id,
            workspacePath,
            sourceName,
            `Deferred observation failed after notify reconciliation committed: ${error instanceof Error ? error.message : String(error)}`,
            acc,
            drainedHistory,
          );
        }
      }
      for (const item of drained) {
        if (
          item.monitor.frontmatter.payload?.form === 'prose' &&
          this.interpretAdapter
        ) {
          try {
            await this.runInterpret(
              item.monitor,
              item.event,
              item.diffText,
              item.sessions,
            );
          } catch (error) {
            this.reportNotifyEditFailure(
              monitor.id,
              workspacePath,
              sourceName,
              `Interpret failed after notify edit committed: ${error instanceof Error ? error.message : String(error)}`,
              acc,
              drainedHistory,
            );
          }
        }
      }
    } catch (error) {
      this.admission.block(scope);
      if (error instanceof InvalidNotifyStateError) throw error;
      this.reportNotifyEditFailure(
        monitor.id,
        workspacePath,
        sourceName,
        `Notify edit blocked; accepted holds retained: ${error instanceof Error ? error.message : String(error)}`,
        acc,
        drainedHistory,
      );
      return false;
    }
    return true;
  }

  /**
   * Evaluate ONE monitor on a tick — shared by the persistent (directory) and
   * ephemeral (007 §4) paths so both flow the IDENTICAL scheduling → observe →
   * notify → materialize logic (AP7). Mutates the passed {@link TickAccumulator}
   * exactly as the old inlined loop did. `ephemeralSessionId`, when present,
   * restricts materialized events to that declaring session (007 §4.6 isolation);
   * it is `undefined` for persistent monitors (project into all lead sessions).
   */
  private async evaluateMonitorOnTick(
    monitor: MonitorDefinition,
    source: ObservationSource,
    now: Date,
    workspacePath: string,
    acc: TickAccumulator,
    ephemeralSessionId?: string,
  ): Promise<void> {
    const scope = { workspacePath, monitorId: monitor.id };
    const identity = this.admission.acquireEvaluation(scope);
    try {
      await this.evaluateOwnedMonitorOnTick(
        monitor,
        source,
        now,
        workspacePath,
        acc,
        ephemeralSessionId,
      );
    } finally {
      this.admission.release(scope, identity);
    }
  }

  /**
   * Evaluate one leased scope; concurrent rescans may reconcile it while
   * observe is in flight. Retries the tick drains count in the monitor's one
   * outcome row for the tick (002 §2.7, §15): a later span's batch row absorbs
   * them, and any count no row absorbed is recorded when the tick leaves.
   */
  private async evaluateOwnedMonitorOnTick(
    monitor: MonitorDefinition,
    source: ObservationSource,
    now: Date,
    workspacePath: string,
    acc: TickAccumulator,
    ephemeralSessionId?: string,
  ): Promise<void> {
    const drainedHistory: DrainedHistory = {
      monitorId: monitor.id,
      workspacePath,
      sourceName: monitor.frontmatter.watch.type,
      count: 0,
    };
    try {
      await this.evaluateMonitorTickOutcome(
        monitor,
        source,
        now,
        workspacePath,
        acc,
        drainedHistory,
        ephemeralSessionId,
      );
    } finally {
      this.recordDrainedHistory(drainedHistory);
    }
  }

  /** The body of {@link evaluateOwnedMonitorOnTick}, which owns `drainedHistory`. */
  private async evaluateMonitorTickOutcome(
    monitor: MonitorDefinition,
    source: ObservationSource,
    now: Date,
    workspacePath: string,
    acc: TickAccumulator,
    drainedHistory: DrainedHistory,
    ephemeralSessionId?: string,
  ): Promise<void> {
    const scope = { workspacePath, monitorId: monitor.id };
    const resuming = this.admission.deferredPollIdentity(scope) !== undefined;
    const sourceName = monitor.frontmatter.watch.type;
    // Preflight the current author config before notify preparation, which can
    // hydrate or flush held work: invalid config must leave that work untouched.
    const preflightErrors = validateWatchScope(
      watchConfig(monitor.frontmatter.watch),
      source.scopeSchema,
      source.name,
    );
    if (preflightErrors.length > 0) {
      // Held work is protected: close the admission gate so a running watcher or
      // poll cannot commit beside it under the rejected definition. Without held
      // work, only batches already requested may finish (002 §2.0, §4.6).
      if (this.hasHeldNotifyWork(monitor.id, workspacePath)) {
        this.admission.block(
          { workspacePath, monitorId: monitor.id },
          monitor.filePath,
        );
      }
      acc.skippedMonitors.push({
        monitorId: monitor.id,
        validationError: preflightErrors.join('; '),
      });
      return;
    }
    // Work this monitor already accepted completes before anything newer
    // (002 §2.7): before held-work reconciliation, a retained poll result,
    // a rollup window flush or a source call. A watched monitor is drained
    // here too, so a notify edit cannot release newer held work ahead of it;
    // its watcher also drains before each pull. Each completion is one
    // synchronous transaction, so the two never complete the same retry.
    // An empty outbox costs one read and no await.
    if (this.hasRetainedWork(monitor.id, workspacePath)) {
      const drained = await this.drainMaterializationRetries(
        monitor.id,
        workspacePath,
        now,
        ephemeralSessionId,
        drainedHistory,
      );
      acc.emittedEventIds.push(...drained.emittedEventIds);
      if (drained.attempted) acc.evaluated.push(monitor.id);
      if (drained.blocked) {
        // No span follows; completed retries are recorded ahead of the block.
        this.recordDrainedHistory(drainedHistory);
        this.reportBlockedDrain(
          monitor.id,
          sourceName,
          workspacePath,
          drained.blocked,
          acc,
        );
        return;
      }
    }
    if (
      !(await this.prepareNotifyPolicy(
        monitor,
        workspacePath,
        acc,
        ephemeralSessionId,
        drainedHistory,
      ))
    ) {
      return;
    }

    // A watcher, or an earlier tick's poll that has not returned, owns
    // acquisition, while this tick still owns notify deadlines (002 §2.3, §2.6).
    const current = this.admission.availablePollPolicy(scope);
    if (!current || resuming) {
      const watched = this.admission.hasWatch(scope);
      const pollStart = this.admission.openPollStart(scope);
      // A poll that began in this minute decides the minute's rollup window when
      // it returns, so its result joins that window (002 §4.4).
      const pollOwnsWindow =
        monitor.frontmatter.notify?.strategy === 'rollup' &&
        pollStart !== undefined &&
        epochMinute(pollStart.getTime()) === epochMinute(now.getTime());
      if (watched || (pollStart !== undefined && !pollOwnsWindow))
        await this.flushMonitorDeadline(
          monitor,
          scope,
          now,
          acc,
          drainedHistory,
          ephemeralSessionId,
          // A forced release belongs to the tick that owns the poll (issue #801).
          watched && acc.force,
        );
      return;
    }
    const targetKey = this.targetAcquisitionKey(current);
    if (targetKey !== this.targetAcquisitionKey(monitor)) return;
    monitor = this.applyWatchPolicy(monitor, current);

    const identity = this.admission.acquirePoll(scope);
    if (!identity) return;
    let attempt;
    let expectedSourceState = '';
    let precedingWork: PrecedingWork | undefined;
    try {
      const acquisition = this.acquireSourceAttempt(
        current,
        scope,
        targetKey,
        ephemeralSessionId,
        () =>
          isDeepStrictEqual(
            this.admission.pollPolicy(scope, identity),
            current,
          ),
        () => {
          const { sourceState, notifyState } = this.store.getMonitorState(
            monitor.id,
            workspacePath,
          );
          expectedSourceState = sourceStateToken(sourceState);
          precedingWork = this.admittedWork(
            monitor.id,
            workspacePath,
            notifyState,
          );
          return (now) =>
            source.observe(watchConfig(current.frontmatter.watch), {
              previousState: sourceState,
              now,
              workspacePath,
            });
        },
        false,
        acc.force,
      );
      attempt =
        acquisition instanceof Promise ? await acquisition : acquisition;
    } catch (error) {
      this.admission.release(scope, identity);
      throw error;
    }
    if (!attempt || !('result' in attempt)) {
      this.admission.release(scope, identity);
      if (attempt && 'schedule' in attempt) {
        if (!attempt.schedule.due)
          acc.skippedMonitors.push(
            attempt.schedule.nextDueAt
              ? { monitorId: monitor.id, nextDueAt: attempt.schedule.nextDueAt }
              : { monitorId: monitor.id, waitingForCron: true },
          );
        await this.flushMonitorDeadline(
          monitor,
          scope,
          attempt.now,
          acc,
          drainedHistory,
          ephemeralSessionId,
          false,
        );
      }
      return;
    }

    let observationResult;
    let acquiredAtMs: number;
    try {
      now = attempt.now;
      this.admission.startPoll(scope, identity, now);
      if (!acc.evaluated.includes(monitor.id)) acc.evaluated.push(monitor.id);
      observationResult = await attempt.result;
      acquiredAtMs = Date.now();
    } catch (observeError) {
      if (isObservationCancelled(observeError)) {
        this.admission.release(scope, identity);
        this.recordDrainedHistory(drainedHistory);
        return;
      }
      // observe() failed: ingest() is NOT called, which preserves sourceState
      // and the last successful observation. The acquisition remains durable
      // so the source cannot be called again before cadence permits (002 §2.1).
      const message =
        observeError instanceof Error
          ? observeError.message
          : String(observeError);
      // Same source as the audit row below: surface it on the tick result so
      // `daemon once`/`daemon run` can report the failure instead of a bare
      // `emitted 0`.
      acc.erroredObservations.push({ monitorId: monitor.id, message });
      // Runtime-owned timing does not wait on the source (002 §2.6): work held
      // before the failure still flushes at its debounce deadline or rollup
      // window. Like a successful poll, the flush is admitted synchronously
      // while this poll still owns admission; only then is the slot released.
      const flush = this.flushHeldWorkDespiteSourceFailure(
        monitor,
        scope,
        identity,
        now,
        ephemeralSessionId,
        drainedHistory,
      );
      this.admission.release(scope, identity);
      await this.reportHeldNotifyFlush(
        flush,
        monitor.id,
        workspacePath,
        sourceName,
        acc,
        drainedHistory,
      );
      // The source failure is recorded after any flush, so it stays the
      // newest outcome: progress on held work never reads as a healthy source.
      this.recordDrainedHistory(drainedHistory);
      this.recordErroredHistory(monitor.id, workspacePath, sourceName, message);
      return;
    }

    const latest = this.admission.pollPolicy(scope, identity);
    if (latest === undefined) {
      this.admission.release(scope, identity);
      return;
    }

    // A returned result is retained in process memory until a later public
    // rescan admits it. Returning this tick keeps the daemon free to recover the
    // failed edit; no new source call or baseline can overtake the retained result.
    // A blocked span reaches no admission, so it records no drop and queues no
    // retry: the result and the durable holds stay as they are (002 §2, §4.6).
    if (latest === null) {
      this.admission.defer(scope, identity, {
        monitor,
        now,
        result: observationResult,
        acquiredAtMs,
        expectedSourceState,
        precedingWork,
        ...(ephemeralSessionId !== undefined ? { ephemeralSessionId } : {}),
      });
      this.reportNotifyEditFailure(
        monitor.id,
        workspacePath,
        sourceName,
        'Notify admission blocked; returned observation retained until reconciliation succeeds.',
        acc,
        drainedHistory,
      );
      return;
    }
    monitor = this.applyWatchPolicy(monitor, latest);

    // Block 2 — ingest(): a materialization failure is returned once it has a
    // durable outcome (a queued retry, or an in-transaction `errored` row when
    // the outbox cannot retain its suffix). Only a transaction-wide ROLLBACK or
    // a storage failure (outbox, state or that `errored` write) still throws,
    // because no source advance can safely commit; this catch reports it while
    // leaving the prior source baseline available.
    try {
      const ingestion = this.ingest(
        monitor,
        observationResult.observations,
        now,
        {
          workspacePath,
          acquiredAtMs,
          expectedSourceState,
          precedingWork,
          ...(observationResult.nextState !== undefined
            ? { nextSourceState: { value: observationResult.nextState } }
            : {}),
          ...(observationResult.outcome
            ? { sourceOutcome: observationResult.outcome }
            : {}),
          ...runVerdict(observationResult),
          ...(ephemeralSessionId !== undefined ? { ephemeralSessionId } : {}),
          onErrored: (message) =>
            acc.erroredObservations.push({ monitorId: monitor.id, message }),
          drained: drainedHistory,
          releaseHeldDebounce: acc.force,
        },
      );
      // Deterministic admission ran synchronously in that call; relinquish the
      // poll slot before awaiting post-commit Interpret.
      this.admission.release(scope, identity);
      const ingested = await ingestion;
      acc.emittedEventIds.push(...ingested.emittedEventIds);
      if (ingested.failures.length > 0) {
        acc.erroredObservations.push({
          monitorId: monitor.id,
          message: summarizeMaterializationFailures(ingested.failures),
        });
      }
    } catch (ingestError) {
      // A synchronous failure may still own admission; an asynchronous
      // rejection may resume after this poll relinquished it to a successor.
      // Only the current owner can retire the slot and wake its waiters.
      this.admission.release(scope, identity);
      const message = errorMessage(ingestError);
      acc.erroredObservations.push({ monitorId: monitor.id, message });
      this.recordDrainedHistory(drainedHistory);
      this.recordErroredHistory(monitor.id, workspacePath, sourceName, message);
    }
  }

  /**
   * Complete one monitor's retained materialization work, oldest admission
   * first, until its outbox is empty or a retry cannot complete now
   * (002 §2.7). Each retry renders the event its stored envelope describes and
   * commits it, its projections and the removal of the retry row together;
   * only sessions registered before the observation was admitted receive it.
   *
   * A failed attempt advances the retry's persisted backoff and records an
   * `errored` history row, and the drain stops there: a younger retry never
   * completes ahead of an older one. A terminal or backing-off retry is
   * reported to the caller without an attempt. The source is never invoked.
   */
  private async drainMaterializationRetries(
    monitorId: string,
    workspacePath: string,
    now: Date,
    restrictToSessionId?: string,
    drained?: DrainedHistory,
  ): Promise<RetryDrainResult> {
    const result: RetryDrainResult = { attempted: false, emittedEventIds: [] };
    for (;;) {
      const retry = this.store.oldestMaterializationRetry(
        monitorId,
        workspacePath,
      );
      if (!retry) return result;
      // A retained observation of a verify artifact whose cleanup authority
      // took effect after it was queued is dropped, not drained (002 §2.8).
      // This runs before the terminal and backoff checks, so a dropped row
      // never holds back newer legitimate work, even when it is terminal.
      // The discard evaluates the same predicate on the same row under its
      // writer lock, so a refused discard means the row is gone or no longer
      // retired (authority can lapse before it is recorded); the re-read decides.
      if (
        this.withoutRetiredVerifyArtifacts(
          monitorId,
          workspacePath,
          [retry],
          (r) => r.envelope.observation.objectKey,
        ).length === 0
      ) {
        const blocked = this.discardRetiredRetry(
          monitorId,
          workspacePath,
          retry,
          drained,
        );
        if (blocked) return { ...result, blocked };
        continue;
      }
      if (retry.status === 'terminal') {
        return {
          ...result,
          blocked: {
            kind: 'terminal',
            message: terminalRetryMessage(monitorId, retry),
          },
        };
      }
      if (isBackingOff(retry, now)) {
        return {
          ...result,
          blocked: { kind: 'backoff', nextAttemptAt: retry.nextAttemptAt },
        };
      }

      result.attempted = true;
      const { envelope } = retry;
      let materialized: MaterializedObservation;
      try {
        const rendered = this.renderObservationEvent({
          monitor: envelope.monitor,
          sourceName: envelope.monitor.frontmatter.watch.type,
          observation: envelope.observation,
          observedAt: envelope.observedAt,
          acquiredAtMs: envelope.acquiredAtMs,
          workspacePath,
          effectiveUrgency: envelope.effectiveUrgency,
        });
        if (!rendered) {
          throw new Error(
            'The retained observation is suppressed by its payload gate and cannot materialize.',
          );
        }
        const event = this.store.completeMaterializationRetry(
          retry.id,
          rendered.event,
          rendered.baseline,
          restrictToSessionId !== undefined
            ? { restrictToSessionId }
            : undefined,
        );
        materialized = {
          monitor: envelope.monitor,
          event,
          diffText: rendered.diffText,
          projectedSessionIds: this.store.projectedSessionIdsForLastEvent(),
        };
      } catch (retryError) {
        // Another writer recorded the artifact's cleanup after this drain
        // read the row. Completion refused under its writer lock and wrote
        // nothing; the row is dropped as if the read had seen the authority.
        if (retryError instanceof RetiredVerifyArtifactRetryError) {
          const blocked = this.discardRetiredRetry(
            monitorId,
            workspacePath,
            retry,
            drained,
          );
          if (blocked) return { ...result, blocked };
          continue;
        }
        const cause = errorMessage(retryError);
        let message = retryDrainReport(retry.id, `failed: ${cause}`);
        try {
          // Backoff starts at this attempt, not at the tick's start.
          this.store.markMaterializationRetryFailed(retry.id, cause);
        } catch (stateError) {
          message += ` Recording the failed attempt also failed: ${errorMessage(stateError)}`;
        }
        // Retries completed before this one are recorded first, so the
        // failure stays the newest outcome (002 §2.7).
        this.recordDrainedHistory(drained);
        this.recordErroredHistory(
          monitorId,
          workspacePath,
          retry.sourceName,
          message,
        );
        return { ...result, blocked: { kind: 'failed', message } };
      }
      result.emittedEventIds.push(materialized.event.id);
      if (drained) drained.count += 1;
      // Interpret follows the committed completion, as it does for a span.
      await this.interpretMaterializedObservation(materialized, workspacePath);
    }
  }

  /**
   * Drop one retained row whose observation is a verify artifact with cleanup
   * authority in effect (002 §2.8), for {@link drainMaterializationRetries}.
   * The store re-evaluates authority on the same row under its writer lock, so
   * a refused discard means the row is gone or no longer retired: the caller
   * re-reads the oldest row and that read decides. A discard that cannot
   * commit is a failed drain step, reported like a failed completion: the row
   * stays in place, an `errored` history row is recorded, and the returned
   * block holds the monitor behind it.
   */
  private discardRetiredRetry(
    monitorId: string,
    workspacePath: string,
    retry: MaterializationRetryRecord,
    drained?: DrainedHistory,
  ): RetryDrainBlock | undefined {
    try {
      this.store.discardRetiredVerifyArtifactRetry(retry.id);
      return undefined;
    } catch (discardError) {
      const message = retryDrainReport(
        retry.id,
        `could not be discarded after its verify artifact's cleanup took effect: ${errorMessage(discardError)}`,
      );
      this.recordDrainedHistory(drained);
      this.recordErroredHistory(
        monitorId,
        workspacePath,
        retry.sourceName,
        message,
      );
      return { kind: 'failed', message };
    }
  }

  /** Whether this workspace/monitor's retry outbox holds any row, pending or terminal. */
  private hasRetainedWork(monitorId: string, workspacePath: string): boolean {
    return (
      this.store.oldestMaterializationRetry(monitorId, workspacePath) !==
      undefined
    );
  }

  /**
   * Report a tick that left retained work in place (002 §2.7). A failed
   * attempt already has its `errored` row; a terminal retry gets one on every
   * tick it keeps the monitor paused, alongside the tick-result entry. A retry
   * that is backing off is a schedule wait, reported with its next attempt
   * time like any monitor that is not yet due.
   */
  private reportBlockedDrain(
    monitorId: string,
    sourceName: string,
    workspacePath: string,
    blocked: RetryDrainBlock,
    acc: TickAccumulator,
  ): void {
    if (blocked.kind === 'backoff') {
      acc.skippedMonitors.push({
        monitorId,
        nextDueAt: blocked.nextAttemptAt,
      });
      return;
    }
    if (blocked.kind === 'terminal') {
      this.recordErroredHistory(
        monitorId,
        workspacePath,
        sourceName,
        blocked.message,
      );
    }
    acc.erroredObservations.push({
      monitorId,
      message: blocked.message,
    });
  }

  /**
   * Hold a watcher's next pull until its monitor's retained work has drained
   * (002 §2.7), retrying on the outbox's own backoff. Failed attempts are
   * reported each time; a terminal retry is reported once and then only
   * rechecked. Returns `false` once the watcher no longer owns its monitor.
   */
  private async drainBeforeWatchPull(
    monitorId: string,
    workspacePath: string,
    signal: AbortSignal,
    ownsWatch: () => boolean,
    onError?: (monitorId: string, error: Error) => void,
  ): Promise<boolean> {
    let reportedTerminal: string | undefined;
    for (;;) {
      if (!ownsWatch()) return false;
      const drained = await this.drainMaterializationRetries(
        monitorId,
        workspacePath,
        new Date(),
      );
      if (drained.emittedEventIds.length > 0) {
        this.refreshWorkspaceSessions(workspacePath);
      }
      const { blocked } = drained;
      if (!blocked) return ownsWatch();
      let waitMs: number;
      if (blocked.kind === 'backoff') {
        waitMs = blocked.nextAttemptAt.getTime() - Date.now();
      } else if (blocked.kind === 'failed') {
        onError?.(monitorId, new Error(blocked.message));
        waitMs = this.failedAttemptWaitMs(monitorId, workspacePath);
      } else {
        // A host may synchronously re-arm or skip in onError. Subscribe
        // first so that repair cannot be lost before the watcher waits.
        const repairWait = this.waitForRetryRepair(
          workspacePath,
          monitorId,
          TERMINAL_RETRY_RECHECK_MS,
          signal,
        );
        try {
          if (blocked.message !== reportedTerminal) {
            reportedTerminal = blocked.message;
            const sourceName =
              this.store.oldestMaterializationRetry(monitorId, workspacePath)
                ?.sourceName ?? 'unknown';
            this.recordErroredHistory(
              monitorId,
              workspacePath,
              sourceName,
              blocked.message,
            );
            onError?.(monitorId, new Error(blocked.message));
          }
          await repairWait.done;
        } finally {
          // A callback/history failure must not leave a timer or subscription
          // behind after this watcher exits. The wait itself never rejects.
          repairWait.cancel();
          await repairWait.done;
        }
        continue;
      }
      await abortableDelay(waitMs, signal);
    }
  }

  /**
   * How long a watcher waits after a failed drain attempt: until the row's
   * persisted next attempt when that is still ahead, and otherwise the retry
   * policy's first delay. The fallback covers a failed attempt whose backoff
   * could not be recorded (or could not be read back), where the row is still
   * due and an immediate retry would spin (008 §8).
   */
  private failedAttemptWaitMs(
    monitorId: string,
    workspacePath: string,
  ): number {
    let nextAttemptAt: Date | null | undefined;
    try {
      nextAttemptAt = this.store.oldestMaterializationRetry(
        monitorId,
        workspacePath,
      )?.nextAttemptAt;
    } catch {
      // The outbox cannot be read; fall back to the floor.
    }
    const untilNext = nextAttemptAt ? nextAttemptAt.getTime() - Date.now() : 0;
    return untilNext > 0 ? untilNext : MATERIALIZATION_RETRY_DELAYS_MS[0];
  }

  /**
   * Record retries a tick drained that no batch row has counted, as one
   * best-effort `triggered` row `{ observed: 0, emitted }` (002 §2.7, §15).
   * Called before the tick writes a later outcome row for the monitor, so an
   * `errored` row stays the newest, and once when the tick leaves the monitor.
   * The count is zeroed, so later calls for the same tick write nothing.
   */
  private recordDrainedHistory(drained: DrainedHistory | undefined): void {
    if (!drained || drained.count === 0) return;
    const emitted = drained.count;
    drained.count = 0;
    try {
      this.store.recordObservationHistory({
        monitorId: drained.monitorId,
        workspacePath: drained.workspacePath,
        sourceName: drained.sourceName,
        result: 'triggered',
        observationData: { observed: 0, emitted },
      });
    } catch {
      // Audit is best-effort; the drained events are already committed.
    }
  }

  /**
   * Best-effort `errored` audit row. A failed write cannot undo committed work,
   * release held work, or turn a rolled-back admission into success.
   */
  private recordErroredHistory(
    monitorId: string,
    workspacePath: string,
    sourceName: string,
    message: string,
  ): void {
    try {
      this.store.recordObservationHistory({
        monitorId,
        workspacePath,
        sourceName,
        result: 'errored',
        observationData: { error: message },
      });
    } catch {
      // Audit is best-effort.
    }
  }

  /**
   * Admission authority for a session-owned declaration must be read under the
   * same SQLite writer lock as notify/event writes. Captured tick lists and
   * process-local poll flags cannot see retirement on another connection.
   * Persistent monitors have no declaring session and retain their own policy.
   */
  private canAdmitEphemeralWork(
    monitorId: string,
    sessionId: string | undefined,
  ): boolean {
    if (sessionId === undefined) return true;
    const declaration = this.store.findEphemeralMonitorById(monitorId);
    return (
      declaration?.status === 'active' &&
      declaration.sessionId === sessionId &&
      this.store.findSessionById(sessionId)?.status === 'active'
    );
  }

  /**
   * Funnel a batch of observations through notify dispatch, persist the updated
   * monitor state, and materialize the emitted observations into durable events.
   * Shared by the tick loop (one-shot `observe()`) and the continuous watcher
   * (`watch()`), so both paths apply identical notify/throttle/debounce semantics
   * and event materialization.
   *
   * `nextSourceState` is the restart baseline associated with this finite poll
   * or watch batch. An omitted checkpoint preserves the prior source state.
   * Source/notify state and every emitted event or retry obligation share the
   * same synchronous commit; no independent watch checkpoint path exists.
   *
   * **Ordering guarantee (G14, 002 §1.1.8):** all durable monitor-state mutation
   * (notify state via `setMonitorState`, per-recipient event rows via
   * `insertEvent`, and snapshot rows via `saveSnapshot`) completes synchronously
   * before the first `await` — the Interpret shell-out. If the process dies mid-
   * Interpret, the projected rows survive and are deliverable without a digest
   * (best-effort fallback, PP4). Concurrent watchers on the single-threaded event
   * loop therefore never interleave a monitor's durable-state mutations with
   * another monitor's, even though `ingest()` is now `async`.
   */
  private async ingest(
    monitor: MonitorDefinition,
    observations: Observation[],
    now: Date,
    options: {
      workspacePath: string;
      /** Source-return time for a poll; other producers retain their own clocks. */
      acquiredAtMs?: number | undefined;
      /** Immutable baseline captured before source code acquires the batch. */
      expectedSourceState: string;
      /**
       * Work admitted when a poll started. A watched batch omits it: the batch
       * is observed as it is admitted, after everything already stored.
       */
      precedingWork?: PrecedingWork | undefined;
      nextSourceState?: { value: unknown };
      sourceOutcome?: 'rebaselined' | 'no-files-matched';
      /** The result's `failure` (003 §2.9). */
      sourceFailure?: string;
      sourceExitCode?: number;
      /**
       * Present only for an ephemeral monitor (007 §4): materialized events
       * project into ONLY this declaring session, never a sibling lead session
       * in the same workspace (007 §4.6 isolation).
       */
      ephemeralSessionId?: string;
      /**
       * Reports the run's `failure` (003 §2.9) and each observation a
       * debounce/rollup hold refused (002 §4.7): the tick loop adds them to
       * `erroredObservations`, a watcher to `onError`. Their durable `errored`
       * rows are written either way. Called only after the admission transaction
       * commits and the span has materialized; an exception it throws is ignored.
       */
      onErrored?: (message: string) => void;
      /** Retries this tick already drained for the monitor (002 §2.7). */
      drained?: DrainedHistory;
      /**
       * Materialize the monitor's debounce batch, including observations
       * this span adds, instead of holding it until `dueAt` (issue #801).
       */
      releaseHeldDebounce?: boolean;
    },
  ): Promise<MaterializationSpanResult> {
    // Pre-filter: a `payload.form: structured` CEL gate that evaluates `false`
    // suppresses delivery entirely (002 §1.1.6). This check MUST run BEFORE
    // dispatchNotify so that suppressed observations never advance notify state
    // and are never counted as emitted in the audit history row.  Running it
    // after dispatch (during materialization) was incorrect: the history row
    // would say `triggered` even though no event was ever materialized.
    const passedObservations = observations.filter((obs) => {
      const shaped = shapeObservation(obs, now, {
        shape: monitor.frontmatter.shape,
        payload: monitor.frontmatter.payload,
      });
      return !shaped.suppressed;
    });

    const admitted = runRuntimeTransaction(this.store, () => {
      // Retirement and admission serialize here, including separate runtimes.
      // An unaccepted late result changes neither the receipt nor the source
      // checkpoint, observation clock, held work or materialized events.
      if (!this.canAdmitEphemeralWork(monitor.id, options.ephemeralSessionId)) {
        return undefined;
      }
      // Read and decide under the same write lock as admission. Another writer's
      // held notify work must participate in dispatch rather than be overwritten
      // by a stale pre-transaction snapshot.
      const monitorState = this.store.getMonitorState(
        monitor.id,
        options.workspacePath,
      );
      if (
        sourceStateToken(monitorState.sourceState) !==
        options.expectedSourceState
      ) {
        throw new Error(
          'Monitor source baseline changed before admission; discard this stale batch and observe again from persisted state.',
        );
      }
      // Incoming-observation boundary (002 §2.8, issue #562): a verify
      // artifact under cleanup authority never enters notify state or
      // emission. Decided under the writer lock so a concurrent cleanup
      // request is honored. The source checkpoint still advances; its opaque
      // state is never rewritten.
      const admittedObservations = this.withoutRetiredVerifyArtifacts(
        monitor.id,
        options.workspacePath,
        passedObservations,
        (observation) => observation.objectKey,
      );
      const preceding =
        options.precedingWork ??
        this.admittedWork(
          monitor.id,
          options.workspacePath,
          monitorState.notifyState,
        );
      const dispatch = this.dispatchNotify(
        monitor,
        admittedObservations.map((observation) =>
          serializeObservation(
            monitor,
            observation,
            now,
            options.acquiredAtMs,
            this.precedingObservationMs(
              monitor.id,
              options.workspacePath,
              observation.objectKey ?? monitor.id,
              preceding,
            ),
          ),
        ),
        now,
        monitorState,
        options.acquiredAtMs,
        options.releaseHeldDebounce === true,
      );
      const spanOptions: MaterializationSpanOptions = {
        // A filtered verify artifact is not an observation of the workspace.
        observed:
          observations.length -
          (passedObservations.length - admittedObservations.length),
        notHeld: dispatch.notHeld.length,
        ...(dispatch.throttleDiscarded &&
        monitor.frontmatter.notify?.strategy === 'throttle'
          ? {
              throttle: {
                discarded: dispatch.throttleDiscarded,
                suppressFor: monitor.frontmatter.notify['suppress-for'],
              },
            }
          : {}),
        workspacePath: options.workspacePath,
        nextMonitorState: {
          sourceState: options.nextSourceState
            ? options.nextSourceState.value
            : monitorState.sourceState,
          // Private pacing identity lets a later effective edit retire this
          // policy's guards across restarts (002 §4.6).
          notifyState: {
            ...dispatch.nextState,
            policyKey: notifyPolicyKey(monitor),
          },
          lastObservationAt: now,
        },
        ...(options.drained ? { drained: options.drained } : {}),
        ...(options.sourceOutcome
          ? { sourceOutcome: options.sourceOutcome }
          : {}),
        ...(options.sourceFailure !== undefined
          ? { sourceFailure: options.sourceFailure }
          : {}),
        ...(options.sourceExitCode !== undefined
          ? { sourceExitCode: options.sourceExitCode }
          : {}),
        ...(options.ephemeralSessionId !== undefined
          ? { ephemeralSessionId: options.ephemeralSessionId }
          : {}),
      };
      return {
        // An observation a hold refused (002 §4.7) is neither emitted nor
        // held. Admission records it as loss in this transaction, together
        // with the state that advances past it: a rollback undoes both, so
        // the refusal is decided again from the prior baseline.
        durable: this.admitSpan(
          monitor,
          dispatch.emitted,
          spanOptions,
          dispatch.notHeld,
        ),
        spanOptions,
        notHeld: dispatch.notHeld,
      };
    });
    if (!admitted) return { emittedEventIds: [], failures: [] };
    // Refusals are reported only once the admission transaction has committed
    // and the span has materialized, so a throwing report callback can never
    // cut off committed work, and a rolled-back span reports none.
    try {
      return await this.finishMaterializationSpan(
        monitor,
        admitted.durable,
        admitted.spanOptions,
      );
    } finally {
      for (const message of [
        ...(options.sourceFailure !== undefined ? [options.sourceFailure] : []),
        ...admitted.notHeld.map((refused) => refused.message),
      ]) {
        try {
          options.onErrored?.(message);
        } catch {
          // Reporting is best-effort: the state, the `errored` row and any
          // materialized events are already committed.
        }
      }
    }
  }

  /** A delivery deadline runs independently of polling and watching (002 §4.3–4.4). */
  private async flushMonitorDeadline(
    monitor: MonitorDefinition,
    scope: AdmissionScope,
    now: Date,
    acc: TickAccumulator,
    drained: DrainedHistory,
    ephemeralSessionId?: string,
    force = acc.force,
  ): Promise<void> {
    const stored = this.store.getMonitorState(
      scope.monitorId,
      scope.workspacePath,
    );
    const { notifyState } = stored;
    const pending = notifyState.pendingDebounce;
    if (
      monitor.frontmatter.notify?.strategy !== 'rollup' &&
      // A deadline left behind by a clock step is capped by the flush below.
      capNotifyDeadlines(monitor, stored, Date.now()) === notifyState &&
      (!pending || (!force && new Date(pending.dueAt) > now))
    )
      return;
    await this.reportHeldNotifyFlush(
      this.flushHeldNotifyWork(
        monitor,
        now,
        scope.workspacePath,
        ephemeralSessionId,
        drained,
        force,
      ),
      scope.monitorId,
      scope.workspacePath,
      monitor.frontmatter.watch.type,
      acc,
      drained,
    );
  }

  /**
   * Flush held notify work whose time has come without acquiring new source
   * observations: a rollup window check on a not-due tick (002 §4.4), or a
   * debounce deadline or rollup window reached while the source's observe()
   * fails (002 §2.6). Notify dispatch runs with an empty arrival set, so it
   * decides exactly as a successful tick with no new observations would.
   *
   * Read the authoritative batch, minute marker, source checkpoint and
   * observation time only after obtaining the writer lock; a schedule
   * snapshot cannot safely supply this decision after another runtime has
   * committed newer work. Only the notify state changes: the source baseline
   * and scheduling timestamp are committed back as they were read, so a flush
   * never stands in for a successful observation.
   */
  private async flushHeldNotifyWork(
    monitor: MonitorDefinition,
    now: Date,
    workspacePath: string,
    ephemeralSessionId?: string,
    drained?: DrainedHistory,
    releaseHeldDebounce = false,
  ): Promise<MaterializationSpanResult> {
    const admitted = runRuntimeTransaction(this.store, () => {
      // An older tick's rollup check or source-failure flush has no authority
      // after retirement, just like a batch returning from observe().
      if (!this.canAdmitEphemeralWork(monitor.id, ephemeralSessionId)) {
        return undefined;
      }
      const current = this.store.getMonitorState(monitor.id, workspacePath);
      const dispatch = this.dispatchNotify(
        monitor,
        [],
        now,
        current,
        undefined,
        releaseHeldDebounce,
      );
      const options: MaterializationSpanOptions = {
        observed: 0,
        workspacePath,
        nextMonitorState: {
          sourceState: current.sourceState,
          notifyState: dispatch.nextState,
          lastObservationAt: current.lastObservationAt ?? null,
        },
        ...(ephemeralSessionId !== undefined ? { ephemeralSessionId } : {}),
        ...(drained ? { drained } : {}),
      };
      return {
        durable: this.admitSpan(monitor, dispatch.emitted, options),
        options,
      };
    });
    // Even an empty matching window commits its minute marker, but routine
    // window checks must not manufacture no-change history or empty deliveries.
    // The check counts what materialized, not what dispatch emitted: a flush
    // whose only held work was a filtered verify artifact (002 §2.8) is empty
    // too. It has already cleared the hold, and it writes no row, so on the
    // failing-source path the source's `errored` row stays the newest (002 §2.6).
    if (
      !admitted ||
      (admitted.durable.materialized.length === 0 &&
        admitted.durable.failures.length === 0)
    )
      return { emittedEventIds: [], failures: [] };
    return await this.finishMaterializationSpan(
      monitor,
      admitted.durable,
      admitted.options,
    );
  }

  /**
   * The held-work flush for a poll whose observe() failed (002 §2.6). Runs
   * under the admission gate current at this moment: a retired poll, or a
   * closed gate for a rejected or missing definition (002 §2.0, §4.6), leaves
   * held work untouched. Everything up to the flush's commit runs before this
   * returns, so the caller can release poll admission right after the call;
   * any failure, including a storage read, arrives as a rejection.
   */
  private async flushHeldWorkDespiteSourceFailure(
    monitor: MonitorDefinition,
    scope: AdmissionScope,
    identity: AdmissionIdentity,
    now: Date,
    ephemeralSessionId: string | undefined,
    drained?: DrainedHistory,
  ): Promise<MaterializationSpanResult> {
    const { workspacePath } = scope;
    const latest = this.admission.pollPolicy(scope, identity);
    if (!latest || !this.hasCurrentNotifyHold(monitor.id, workspacePath)) {
      return { emittedEventIds: [], failures: [] };
    }
    return await this.flushHeldNotifyWork(
      this.applyWatchPolicy(monitor, latest),
      now,
      workspacePath,
      ephemeralSessionId,
      drained,
    );
  }

  /**
   * Put a held-work flush's outcome on the tick result. A flush that rolled
   * back keeps its whole batch held for the next check; it is reported on the
   * tick result and as a best-effort `errored` row, and stays local to this
   * monitor so healthy siblings are still evaluated.
   */
  private async reportHeldNotifyFlush(
    flush: Promise<MaterializationSpanResult>,
    monitorId: string,
    workspacePath: string,
    sourceName: string,
    acc: TickAccumulator,
    drainedHistory?: DrainedHistory,
  ): Promise<void> {
    try {
      const flushed = await flush;
      acc.emittedEventIds.push(...flushed.emittedEventIds);
      if (flushed.failures.length > 0) {
        acc.erroredObservations.push({
          monitorId,
          message: summarizeMaterializationFailures(flushed.failures),
        });
      }
    } catch (error) {
      const message = errorMessage(error);
      acc.erroredObservations.push({ monitorId, message });
      this.recordDrainedHistory(drainedHistory);
      this.recordErroredHistory(monitorId, workspacePath, sourceName, message);
    }
  }

  /**
   * Record one observation admission could not keep as outstanding loss
   * (002 §2), whatever the reason: the retry outbox could not retain it, or a
   * hold refused it (002 §4.7). Every admission loss goes through here, and
   * this and a skipped retry's loss ({@link AgentMonitorRuntime.skipMaterializationRetry})
   * both build their record with `observationLossRecord`, so each gets the
   * same drop identity and the same supersession rule. Must run inside the
   * admitting span's transaction, at the lost observation's place in the
   * span's order (see {@link RuntimeStore.recordObservationLoss}).
   */
  private recordObservationLoss(
    monitorId: string,
    sourceName: string,
    workspacePath: string,
    observation: Observation,
    observationData: Record<string, unknown> & { error: string },
  ): void {
    this.store.recordObservationLoss({
      monitorId,
      workspacePath,
      sourceName,
      ...observationLossRecord(observation, observationData),
    });
  }

  /**
   * Synchronously persist the event prefix, ordered retry suffix, losses and
   * state. Caller holds the outer immediate transaction; individual events use
   * nested savepoints. No adapter or producer callback is allowed in this
   * boundary.
   *
   * `notHeld` are the dispatch's hold refusals (002 §4.7). Each is recorded as
   * loss at its place in observation order, after the `emittedBefore` events
   * that precede it, so the drop watermark (002 §2) orders it against its
   * siblings exactly as an unretained drop is ordered. Once a retained suffix
   * has started, later refusals are recorded after that suffix is queued: the
   * suffix's admission positions are reserved only then, and a retry of an
   * older observation must not supersede a newer loss.
   *
   * A refusal's `emittedBefore` counts positions in `dispatched`. Admission
   * places it among the envelopes that survive the ownership filter instead
   * (002 §2.8), so a dropped artifact never pushes a refusal past a newer
   * event of its key.
   */
  private admitSpan(
    monitor: MonitorDefinition,
    dispatched: StoredObservationEnvelope[],
    options: MaterializationSpanOptions,
    notHeld: readonly NotHeldObservation[] = [],
  ): DurableMaterializationSpan {
    // Held-emission boundary (002 §2.8, issue #562): a held envelope for a
    // verify artifact whose cleanup authority took effect while it waited
    // (debounce, rollup or escalation flush) is dropped here, before
    // materialization or retry admission. Its batch siblings keep their order.
    const emitted = this.withoutRetiredVerifyArtifacts(
      monitor.id,
      options.workspacePath,
      dispatched,
      (envelope) => envelope.observation.objectKey,
    );
    const refusals = refusalsAmongKept(notHeld, dispatched, emitted);
    const materialized: MaterializedObservation[] = [];
    const failures: MaterializationFailure[] = [];
    const retention = new SuffixRetention(
      this.store,
      monitor.id,
      options.workspacePath,
      emitted,
    );
    let deferRemaining = false;
    let refusalsRecorded = 0;
    const recordRefusalsBefore = (position: number) => {
      for (
        let refusal = refusals[refusalsRecorded];
        refusal !== undefined && refusal.emittedBefore <= position;
        refusal = refusals[++refusalsRecorded]
      ) {
        this.recordObservationLoss(
          monitor.id,
          monitor.frontmatter.watch.type,
          options.workspacePath,
          refusal.observation,
          heldRefusalData(refusal),
        );
      }
    };

    for (const [index, envelope] of emitted.entries()) {
      if (!deferRemaining) recordRefusalsBefore(index);
      if (deferRemaining) {
        failures.push({
          envelope,
          message:
            'Deferred behind an earlier observation that failed materialization.',
          retained: true,
          auditError: false,
        });
        continue;
      }
      try {
        const result = this.materializeObservation({
          monitor: envelope.monitor,
          sourceName: envelope.monitor.frontmatter.watch.type,
          observation: envelope.observation,
          observedAt: envelope.observedAt,
          acquiredAtMs: envelope.acquiredAtMs,
          workspacePath: options.workspacePath,
          effectiveUrgency: envelope.effectiveUrgency,
          ...(options.ephemeralSessionId !== undefined
            ? { restrictToSessionId: options.ephemeralSessionId }
            : {}),
        });
        if (result) {
          materialized.push({
            monitor: envelope.monitor,
            ...result,
            projectedSessionIds: this.store.projectedSessionIdsForLastEvent(),
          });
        }
      } catch (materializeError) {
        rethrowIfRuntimeTransactionAborted(this.store, materializeError);
        const message = errorMessage(materializeError);
        const refusal = retention.refusal(index);
        if (refusal === undefined) {
          deferRemaining = true;
          failures.push({
            envelope,
            message,
            retained: true,
            auditError: true,
          });
          continue;
        }
        // The outbox cannot take this suffix, and replaying the span would
        // fail the same way, so holding the baseline would stop the monitor
        // for good. Record the terminal outcome in this transaction instead
        // and keep admitting later siblings: nothing older is queued ahead of
        // them. A failure writing this row rolls back the span, like any
        // other storage failure.
        const unretainedData = unretainedObservationData(
          envelope.observation,
          message,
          refusal,
          index,
          emitted.length,
        );
        const unretained = unretainedData.error;
        this.recordObservationLoss(
          monitor.id,
          envelope.monitor.frontmatter.watch.type,
          options.workspacePath,
          envelope.observation,
          unretainedData,
        );
        failures.push({
          envelope,
          message: unretained,
          retained: false,
          auditError: false,
        });
      }
    }

    const retained = failures.filter((failure) => failure.retained);
    if (retained.length > 0) {
      // The store's default clock starts backoff at enqueue, after acquisition
      // and prefix materialization. Tick/envelope time is observation provenance
      // and must not consume the initial delay or be rewritten to repair it.
      // `SuffixRetention` already established that this suffix fits and is
      // serializable; a throw here is a storage failure and rolls back the span.
      this.store.enqueueMaterializationRetries(
        retained.map((failure) => ({
          workspacePath: options.workspacePath,
          monitorId: monitor.id,
          sourceName: failure.envelope.monitor.frontmatter.watch.type,
          envelope: failure.envelope,
          error: failure.message,
        })),
      );
    }
    // Refusals after every emitted envelope, or after a retained suffix began.
    recordRefusalsBefore(Number.POSITIVE_INFINITY);

    // State follows suffix admission so either failure also rolls back every
    // successful sibling, preserving the prior source/notify replay boundary.
    this.store.setMonitorState(
      monitor.id,
      options.workspacePath,
      options.nextMonitorState,
    );
    return { materialized, failures };
  }

  /** Audit and interpret only the deterministic result of a successful outer commit. */
  private async finishMaterializationSpan(
    monitor: MonitorDefinition,
    durable: DurableMaterializationSpan,
    options: MaterializationSpanOptions,
  ): Promise<MaterializationSpanResult> {
    const observed = options.observed;
    // Retries drained earlier in this tick are this tick's emissions too.
    const drainedCount = options.drained?.count ?? 0;
    const emittedCount = durable.materialized.length + drainedCount;
    // Drops this span already recorded in its admission transaction. The batch
    // row carries the count so readers can tell this span did not complete
    // cleanly, even though its row is newer than the drop rows (002 §2).
    const notRetainedCount = durable.failures.filter(
      ({ retained }) => !retained,
    ).length;
    // Refusals at hold acceptance (002 §4.7) already have their own `errored`
    // loss rows. They count in `observed` but never make a span `suppressed`.
    const notHeld = options.notHeld ?? 0;
    // Do not write a false batch-level `triggered` row when every dispatched
    // envelope failed, nor a `suppressed` row for a span whose only
    // observations a hold refused. Individual rows are the truthful outcome.
    const { sourceFailure } = options;
    const throttleData = options.throttle
      ? {
          throttleDiscarded: options.throttle.discarded,
          throttleSuppressFor: options.throttle.suppressFor,
        }
      : {};
    if (
      sourceFailure === undefined &&
      (emittedCount > 0 ||
        (durable.failures.length === 0 &&
          (notHeld === 0 || observed > notHeld)))
    ) {
      try {
        this.store.recordObservationHistory({
          monitorId: monitor.id,
          workspacePath: options.workspacePath,
          sourceName: monitor.frontmatter.watch.type,
          result:
            emittedCount > 0
              ? 'triggered'
              : observed === 0 && options.sourceOutcome !== undefined
                ? options.sourceOutcome
                : observed > notHeld
                  ? 'suppressed'
                  : 'no-change',
          observationData: {
            observed,
            emitted: emittedCount,
            ...(notRetainedCount > 0 ? { notRetainedCount } : {}),
            ...(notHeld > 0 ? { notHeld } : {}),
            ...throttleData,
            ...(options.sourceExitCode !== undefined
              ? { exitCode: options.sourceExitCode }
              : {}),
            // A `triggered` row would otherwise hide what the source reported
            // on a tick whose emissions came from elsewhere (002 §15).
            ...(emittedCount > 0 &&
            observed === 0 &&
            options.sourceOutcome !== undefined
              ? { sourceOutcome: options.sourceOutcome }
              : {}),
          },
        });
      } catch {
        // Audit is best-effort and cannot roll back committed runtime state.
      }
      if (options.drained) options.drained.count = 0;
    }
    for (const failure of durable.failures.filter(
      ({ auditError }) => auditError,
    )) {
      this.recordErroredHistory(
        monitor.id,
        options.workspacePath,
        monitor.frontmatter.watch.type,
        failure.message,
      );
    }

    // A failed run replaces the batch row and is written last, so it stays the
    // newest outcome whatever the span materialized (002 §15).
    if (sourceFailure !== undefined) {
      try {
        this.store.recordObservationHistory({
          monitorId: monitor.id,
          workspacePath: options.workspacePath,
          sourceName: monitor.frontmatter.watch.type,
          result: 'errored',
          observationData: {
            error: sourceFailure,
            observed,
            // Drained retries count here: a separate `triggered` row would
            // supersede drops this same span recorded (002 §2).
            emitted: emittedCount,
            ...(notRetainedCount > 0 ? { notRetainedCount } : {}),
            ...(notHeld > 0 ? { notHeld } : {}),
            ...throttleData,
          },
        });
      } catch {
        // Audit is best-effort and cannot roll back committed runtime state.
      }
      if (options.drained) options.drained.count = 0;
    }

    // Every event/projection/snapshot is committed before optional async work.
    // Each event carries its own recipient set rather than another event's.
    for (const materialized of durable.materialized) {
      await this.interpretMaterializedObservation(
        materialized,
        options.workspacePath,
      );
    }
    return {
      emittedEventIds: durable.materialized.map(({ event }) => event.id),
      failures: durable.failures,
    };
  }

  /**
   * Interpret only committed work; optional adapter failures cannot undo
   * admission. A failure is recorded best-effort as an `errored` row.
   */
  private async interpretMaterializedObservation(
    materialized: MaterializedObservation,
    workspacePath: string,
  ): Promise<void> {
    if (
      materialized.monitor.frontmatter.payload?.form !== 'prose' ||
      !this.interpretAdapter
    ) {
      return;
    }
    try {
      await this.runInterpret(
        materialized.monitor,
        materialized.event,
        materialized.diffText,
        materialized.projectedSessionIds,
      );
    } catch (error) {
      this.recordErroredHistory(
        materialized.monitor.id,
        workspacePath,
        materialized.monitor.frontmatter.watch.type,
        errorMessage(error),
      );
    }
  }

  /** Refresh projections only after the workspace's deterministic admission has settled. */
  private refreshWorkspaceSessions(workspacePath: string): void {
    for (const session of this.store.sessionsForWorkspace(workspacePath)) {
      this.refreshHookStateAfterCommit(session.id);
    }
  }

  /**
   * Refuse to run on duplicate monitor ids: state is keyed by monitorId, so
   * processing aliased monitors would corrupt persisted source/notify state (SP2).
   */
  private assertNoDuplicateIds(
    result: Awaited<ReturnType<typeof scanMonitors>>,
    monitorsDir: string,
  ): void {
    if (result.duplicateIds.length === 0) return;
    const details = result.duplicateIds
      .map((dup) => `"${dup.id}" (${dup.filePaths.join(', ')})`)
      .join('; ');
    throw new Error(
      `Duplicate monitor ids in ${monitorsDir}: ${details}. ` +
        'Monitor ids are derived from folder names and must be unique within a tree.',
    );
  }

  /**
   * Start continuous watchers for every scanned monitor whose source implements
   * `watch()` (G5). Each yielded finite batch is funnelled through the same
   * pipeline as a ticked `observe()` (notify dispatch → materialization →
   * projection). Returns a handle whose `stop()` aborts and awaits every watcher.
   * While a watcher is active, the tick loop skips that monitor's `observe()`, so
   * it is never driven twice. A source without `watch()` creates no factory:
   * only already-owned scopes reconcile here, and unowned polling state remains
   * untouched for the tick loop.
   *
   * If startup fails part-way, the watchers this call started are aborted and
   * awaited before it rejects, because the caller gets no handle for them.
   *
   * Restart-safety: every accepted batch commits its associated source state.
   * Re-established watchers receive that baseline as previousState.
   */
  async watchMonitors(
    monitorsDir: string,
    workspacePath = monitorsDir,
    options: { onError?: (monitorId: string, error: Error) => void } = {},
  ): Promise<WatchHandle> {
    const result = await this.scanDefinitions(monitorsDir, workspacePath);
    this.assertNoDuplicateIds(result, monitorsDir);

    const startup: TickAccumulator = {
      evaluated: [],
      emittedEventIds: [],
      erroredObservations: [],
      skippedMonitors: [],
      force: false,
    };
    const invalidNotifyIds = await this.reportBlockedNotifyStates(
      result,
      workspacePath,
      startup,
    );
    const reportInvalidState = (monitorId: string, error: Error) => {
      if (options.onError) options.onError(monitorId, error);
      else process.stderr.write(`${error.message}\n`);
    };
    for (const error of startup.erroredObservations) {
      const diagnostic = new Error(error.message);
      if (invalidNotifyIds.has(error.monitorId))
        reportInvalidState(error.monitorId, diagnostic);
      else options.onError?.(error.monitorId, diagnostic);
    }

    const controllers = new Map<string, AbortController>();
    const tasks: Promise<void>[] = [];
    const stopStarted = async () => {
      for (const controller of controllers.values()) controller.abort();
      // Each watcher task releases its OWN active-watcher slot in its `finally`
      // (token-guarded), so by the time every task settles the slots are freed
      // without an unconditional delete here that could evict a newer watcher
      // that re-established the id after this one exited.
      await Promise.allSettled(tasks);
    };

    for (const parsed of result.monitors) {
      try {
        const errorStart = startup.erroredObservations.length;
        const read = this.readCurrentNotifyDefinition(
          parsed.monitor.id,
          workspacePath,
          parsed.monitor.filePath,
        );
        const monitor = this.revalidateDiscoveredMonitor(
          parsed.monitor,
          workspacePath,
          startup,
          read instanceof Promise ? await read : read,
        );
        if (!monitor) {
          for (const error of startup.erroredObservations.slice(errorStart)) {
            options.onError?.(error.monitorId, new Error(error.message));
          }
          continue;
        }
        const sourceName = monitor.frontmatter.watch.type;
        const source = this.registry.get(sourceName);
        if (!source) {
          // Never leave an existing watcher open under an unresolved definition;
          // classify retained work from current scoped state, not the earlier scan.
          this.admission.block(
            { workspacePath, monitorId: monitor.id },
            monitor.filePath,
          );
          if (this.hasCurrentNotifyHold(monitor.id, workspacePath)) {
            const message = `Notify edit blocked: unknown source "${sourceName}"; accepted holds retained.`;
            this.reportNotifyEditFailure(
              monitor.id,
              workspacePath,
              sourceName,
              message,
              startup,
            );
            options.onError?.(monitor.id, new Error(message));
            continue;
          }
          const error = new Error(`unknown source "${sourceName}"`);
          if (options.onError) {
            options.onError(monitor.id, error);
          } else {
            process.stderr.write(
              `Monitor "${monitor.id}" skipped: ${error.message}\n`,
            );
          }
          continue;
        }
        const scope = { workspacePath, monitorId: monitor.id };
        const canWatch = typeof source.watch === 'function';
        // Factory capability does not exempt existing watcher/poll ownership from
        // the current definition's admission boundary. Unowned observe-only scopes
        // remain ordinary polling work, untouched by watcher startup.
        if (!canWatch && !this.admission.hasOwners(scope)) continue;
        // Watch startup is a source execution boundary just like a one-shot tick.
        // Isolate bad config before reserving a watcher slot or touching its state.
        const errors = validateWatchScope(
          watchConfig(monitor.frontmatter.watch),
          source.scopeSchema,
          source.name,
        );
        if (errors.length > 0) {
          // Held work is protected: close the admission gate so an existing watcher
          // or poll cannot commit beside it under the rejected definition. Without
          // held work, only batches already requested may finish (002 §2.0, §4.6).
          if (this.hasHeldNotifyWork(monitor.id, workspacePath)) {
            this.admission.block(
              { workspacePath, monitorId: monitor.id },
              monitor.filePath,
            );
          }
          const error = new Error(errors.join('; '));
          if (options.onError) {
            options.onError(monitor.id, error);
          } else {
            process.stderr.write(
              `Monitor "${monitor.id}" skipped: ${error.message}\n`,
            );
          }
          continue;
        }
        const controller = new AbortController();
        const identity = canWatch
          ? this.admission.acquireWatch(scope)
          : undefined;
        if (identity) {
          controllers.set(monitor.id, controller);
          this.watchControllers.set(controller, {
            ...scope,
            filePath: monitor.filePath,
            identity,
          });
        }
        try {
          const errorStart = startup.erroredObservations.length;
          const emittedStart = startup.emittedEventIds.length;
          // Work retained before startup (including before a restart) drains
          // before held work is reconciled or the source is asked for anything
          // (002 §2.7). If it cannot drain yet, the admission gate stays closed
          // and no edit is reconciled; a later tick drains it and opens the gate.
          const blocked = this.hasRetainedWork(monitor.id, workspacePath)
            ? await this.drainMaterializationRetries(
                monitor.id,
                workspacePath,
                new Date(),
              ).then((drained) => {
                startup.emittedEventIds.push(...drained.emittedEventIds);
                return drained.blocked;
              })
            : undefined;
          try {
            if (blocked) {
              this.admission.block(
                { workspacePath, monitorId: monitor.id },
                monitor.filePath,
              );
              this.reportBlockedDrain(
                monitor.id,
                monitor.frontmatter.watch.type,
                workspacePath,
                blocked,
                startup,
              );
            } else {
              await this.prepareNotifyPolicy(monitor, workspacePath, startup);
            }
          } finally {
            // Publish committed retries even if the subsequent notify read
            // fails and this source's watcher cannot start.
            if (startup.emittedEventIds.length > emittedStart) {
              this.refreshWorkspaceSessions(workspacePath);
            }
          }
          for (const error of startup.erroredObservations.slice(errorStart)) {
            options.onError?.(error.monitorId, new Error(error.message));
          }
          if (!identity) continue;

          tasks.push(
            this.consumeWatch(
              monitor,
              scope,
              controller,
              identity,
              options.onError,
            ),
          );
        } catch (error) {
          if (identity) {
            controller.abort();
            controllers.delete(monitor.id);
            this.watchControllers.delete(controller);
            this.admission.release(scope, identity);
          }
          throw error;
        }
      } catch (error) {
        try {
          if (!(error instanceof InvalidNotifyStateError)) throw error;
          if (this.recordInvalidNotifyState(startup, error)) {
            reportInvalidState(error.monitorId, error);
          }
        } catch (fatal) {
          // The caller gets no handle, so nothing else could stop these.
          await stopStarted();
          throw fatal;
        }
      }
    }

    const monitorIds = [...controllers.keys()];
    let stopped = false;
    return {
      monitorIds,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        await stopStarted();
      },
    };
  }

  /**
   * Admit each finite watch batch before interpretation and the next iterator
   * pull. A whole-admission failure ends this iterator so its source cannot
   * advance beyond work that is absent from durable storage. Retained retries
   * count as successful admission, and the watcher drains them before its
   * next pull (002 §2.7).
   */
  private async consumeWatch(
    monitor: MonitorDefinition,
    scope: AdmissionScope,
    controller: AbortController,
    identity: AdmissionIdentity,
    onError?: (monitorId: string, error: Error) => void,
  ): Promise<void> {
    const { workspacePath } = scope;
    const { signal } = controller;
    const ownsWatch = () =>
      !signal.aborted && this.admission.ownsWatch(scope, identity);
    let iterator: AsyncIterator<ObservationResult> | undefined;
    let completed = false;
    let expectedSourceState = '';
    let definitionRecheckMs = WATCH_DEFINITION_RECHECK_INITIAL_MS;
    try {
      // Startup keeps the gate closed until retained work and policy reconcile.
      await this.admission.waitForWatchDefinition(scope, identity, signal);
      while (ownsWatch()) {
        if (
          this.hasRetainedWork(monitor.id, workspacePath) &&
          !(await this.drainBeforeWatchPull(
            monitor.id,
            workspacePath,
            signal,
            ownsWatch,
            onError,
          ))
        )
          break;

        const pull = await this.admission.resumeWatch(
          scope,
          identity,
          signal,
          async (current) => {
            const targetKey = this.targetAcquisitionKey(current);
            const canPull = () =>
              isDeepStrictEqual(
                this.admission.watchPolicy(scope, identity, signal),
                current,
              );
            if (iterator && targetKey !== this.targetAcquisitionKey(monitor)) {
              controller.abort();
              return undefined;
            }
            const source = this.registry.get(current.frontmatter.watch.type);
            if (!source?.watch)
              throw new Error(
                `Monitor "${monitor.id}" has no available watch source after reconciliation.`,
              );
            const watch = source.watch.bind(source);
            const next = (now: Date) => {
              if (!iterator) {
                monitor = current;
                const owner = this.watchControllers.get(controller);
                if (owner) owner.targetKey = targetKey;
                const { sourceState } = this.store.getMonitorState(
                  monitor.id,
                  workspacePath,
                );
                expectedSourceState = sourceStateToken(sourceState);
                iterator = watch(watchConfig(monitor.frontmatter.watch), {
                  previousState: sourceState,
                  now,
                  workspacePath,
                  signal,
                })[Symbol.asyncIterator]();
              }
              return iterator.next();
            };

            // Push sources own their subscription and yield batches as they arrive (002 §2.3).
            if (source.watchMode !== 'pull') {
              const live = this.monitorFiles
                ? await this.monitorFiles.parse(current.filePath, workspacePath)
                : parseMonitorFile(current.filePath);
              if (!canPull()) return { delayMs: 1 };
              if (!this.matchingSourceDefinition(current, targetKey, live)) {
                controller.abort();
                return undefined;
              }
              return { result: next(new Date()) };
            }

            const acquisition = this.acquireSourceAttempt(
              current,
              scope,
              targetKey,
              undefined,
              canPull,
              () => next,
              iterator !== undefined,
            );
            const attempt =
              acquisition instanceof Promise ? await acquisition : acquisition;
            if (!attempt) {
              if (!canPull()) return { delayMs: 1 };
              controller.abort();
              return undefined;
            }
            if ('retryAfterRevision' in attempt) return attempt;
            if ('schedule' in attempt) {
              if (attempt.schedule.due) return { delayMs: 1 };
              const nowMs = attempt.now.getTime();
              const minute = schedulingDefaults.scheduleTickMs;
              const retryMs =
                attempt.schedule.nextDueAt?.getTime() ??
                (Math.floor(nowMs / minute) + 1) * minute;
              return { delayMs: Math.min(retryMs - nowMs, 2_147_483_647) };
            }
            return { result: attempt.result };
          },
        );
        if (!pull) break;
        if ('retryAfterRevision' in pull) {
          await this.admission.waitForWatchDefinition(scope, identity, signal, {
            afterRevision: pull.retryAfterRevision,
            delayMs: definitionRecheckMs,
          });
          definitionRecheckMs = Math.min(
            definitionRecheckMs * 2,
            WATCH_DEFINITION_RECHECK_MAX_MS,
          );
          continue;
        }
        if ('delayMs' in pull) {
          await this.admission.waitForWatchCadence(
            scope,
            identity,
            signal,
            pull.delayMs,
          );
          continue;
        }
        definitionRecheckMs = WATCH_DEFINITION_RECHECK_INITIAL_MS;
        const result = await pull.result;
        if (result.done) {
          completed = true;
          break;
        }
        if (!ownsWatch()) break;
        const batch = result.value;
        // JavaScript plugins may still use the old bare-observation interface.
        // Refuse it rather than inventing a checkpoint association or silently
        // persisting the batch object itself as a fabricated observation.
        if (!isObservationBatch(batch)) {
          throw new Error(
            'watch() must yield an observation batch with an observations array; migrate bare observations and checkpoint callbacks to ObservationResult.',
          );
        }
        const nextExpectedSourceState =
          batch.nextState === undefined
            ? expectedSourceState
            : sourceStateToken(batch.nextState);
        // A closed gate (a failed edit drain, an unresolved source, or a
        // rejected scope with held work) keeps this batch on the consumer's
        // stack: no newer pull, and no drop or retry is recorded for it until
        // valid reconciliation or abort (002 §4.6). Acceptance rereads the gate
        // and this watcher's token in the same synchronous turn as the batch's
        // admission transaction, which `ingest` runs before its first await.
        const accepted = await this.admission.resumeWatch(
          scope,
          identity,
          signal,
          (current) => ({
            ingestion: this.ingest(
              this.applyWatchPolicy(monitor, current),
              batch.observations,
              new Date(),
              {
                workspacePath,
                expectedSourceState,
                ...(batch.nextState !== undefined
                  ? { nextSourceState: { value: batch.nextState } }
                  : {}),
                ...(batch.outcome ? { sourceOutcome: batch.outcome } : {}),
                ...runVerdict(batch),
                onErrored: (message) =>
                  onError?.(monitor.id, new Error(message)),
              },
            ),
          }),
        );
        // Aborted or superseded while the batch waited: it was never admitted.
        if (!accepted) break;
        const ingested = await accepted.ingestion;
        expectedSourceState = nextExpectedSourceState;
        if (ingested.failures.length > 0) {
          onError?.(
            monitor.id,
            new Error(summarizeMaterializationFailures(ingested.failures)),
          );
        }
        this.refreshWorkspaceSessions(workspacePath);
      }
    } catch (error) {
      if (ownsWatch()) {
        const message = errorMessage(error);
        this.recordErroredHistory(
          monitor.id,
          workspacePath,
          monitor.frontmatter.watch.type,
          message,
        );
        onError?.(
          monitor.id,
          error instanceof Error ? error : new Error(message),
        );
      }
    } finally {
      try {
        if (!completed) await iterator?.return?.();
      } catch (error) {
        if (ownsWatch()) onError?.(monitor.id, new Error(errorMessage(error)));
      } finally {
        this.watchControllers.delete(controller);
        this.admission.release(scope, identity);
      }
    }
  }

  status() {
    return this.store.status();
  }

  /**
   * Refresh hook state once the durable change it reflects has committed (002
   * §8). The file is a projection a later refresh rebuilds, so a failure must
   * not fail the operation or reach another session. It is reported as a
   * process warning, once per session until the kind of failure changes.
   */
  private refreshHookStateAfterCommit(sessionId: string): void {
    try {
      this.refreshHookState(sessionId);
      this.hookStateFailures.delete(sessionId);
    } catch (error) {
      // Messages can carry a different temporary file name on each attempt.
      const kind = (error as NodeJS.ErrnoException).code ?? errorMessage(error);
      if (this.hookStateFailures.get(sessionId) === kind) return;
      this.hookStateFailures.set(sessionId, kind);
      process.emitWarning(
        `Hook state for session ${sessionId} was not refreshed: ${errorMessage(error)}`,
        'AgentMonitorsHookStateWarning',
      );
    }
  }

  refreshHookState(sessionId: string): SessionHookState {
    // Lease-aware pending (issue #300): a row reserved by an in-flight channel
    // push is not independently claimable, so it must not be advertised as
    // pending work in the hook-state projection — otherwise the file would
    // disagree with the (lease-aware) claim decision during a reservation.
    // `reserveDelivery`/`releaseDelivery` re-run this so the file tracks the
    // lease as it is taken and dropped.
    const highUnread = this.pendingForClaim(sessionId, 'high');
    const nowMs = this.deliveryDecisionNow().getTime();
    const pendingHigh = highUnread.some((event) => isSettledHigh(event, nowMs));
    const pendingNormal = this.pendingForClaim(sessionId, 'normal').length > 0;
    const pendingLow = this.pendingForClaim(sessionId, 'low').length > 0;
    const state = this.store.sessionHookState(sessionId, {
      high: pendingHigh,
      normal: pendingNormal,
      low: pendingLow,
      titles: highUnread.slice(-5).map((event) => event.title),
    });
    const session = this.store.getSessionById(sessionId);
    // A dormant session's removed directory stays removed (002 §8): `verify`
    // deletes its throwaway session's directory, which the write would recreate.
    // Activity makes the session active again, and the next write restores it.
    const payload = this.adapter(session.adapter).materializeHookState(state);
    if (session.status === 'dormant') {
      updateDormantHookState(session.hookStatePath, payload);
      return state;
    }
    writeJsonAtomic(session.hookStatePath, payload);
    return state;
  }

  /** Keep an independent clock for each source scope a monitor has selected (002 §2.1). */
  private targetAcquisitionKey(monitor: MonitorDefinition): string {
    const { watch, cadence } = monitor.frontmatter;
    const target = { ...watch };
    const schema = this.registry.get(watch.type)?.scopeSchema;
    if (
      typeof watch['interval'] === 'string' &&
      /^\d+[smhd]$/.test(watch['interval']) &&
      (!cadence || !schema || !sourceDeclaresInterval(schema))
    )
      delete target['interval'];
    return createHash('sha256')
      .update(JSON.stringify(canonicalize(target)))
      .digest('hex');
  }

  private cadenceForMonitor(monitor: MonitorDefinition): MonitorCadence {
    return resolveMonitorCadenceForSource(
      monitor.frontmatter,
      this.registry.get(monitor.frontmatter.watch.type),
    );
  }

  private scheduleForMonitor(
    monitor: MonitorDefinition,
    now: Date,
    lastAttemptMs: number | undefined,
  ): PollingDecision {
    const cadence = this.cadenceForMonitor(monitor);
    const nowMs = now.getTime();
    if (cadence.kind === 'cron') {
      const minute = schedulingDefaults.scheduleTickMs;
      const matches = cadence.legacy ? cronMatchesDate : monitorCronMatchesDate;
      const minutesSinceAttempt =
        lastAttemptMs === undefined
          ? undefined
          : Math.floor(nowMs / minute) - Math.floor(lastAttemptMs / minute);
      return {
        // An attempt in the next minute can follow a small clock correction, so
        // its minute is not repeated. A later one precedes a larger step back.
        due:
          (minutesSinceAttempt === undefined ||
            minutesSinceAttempt > 0 ||
            minutesSinceAttempt < -1) &&
          matches(cadence.cron, now, cadence.timezone),
      };
    }
    const nextDueMs =
      lastAttemptMs === undefined ||
      cadence.intervalMs === 0 ||
      clockSteppedBackSince(lastAttemptMs, nowMs)
        ? nowMs
        : lastAttemptMs + cadence.intervalMs;
    return {
      due: nowMs >= nextDueMs,
      nextPollMs: cadence.intervalMs,
      nextDueAt: new Date(Math.min(nextDueMs, 8.64e15)),
    };
  }

  private matchingSourceDefinition(
    monitor: MonitorDefinition,
    targetKey: string,
    live: ParseOutcome,
  ): MonitorDefinition | undefined {
    if (
      live.ok &&
      live.monitor.id === monitor.id &&
      this.targetAcquisitionKey(live.monitor) === targetKey
    )
      return live.monitor;
    return undefined;
  }

  /** Arm under the writer, then revalidate and invoke without holding it. */
  private acquireSourceAttempt<T>(
    monitor: MonitorDefinition,
    scope: AdmissionScope,
    targetKey: string,
    ephemeralSessionId: string | undefined,
    canDispatch: () => boolean,
    prepare: () => (now: Date) => T | Promise<T>,
    continuingWatch = false,
    force = false,
  ): SourceAttempt<T> | Promise<SourceAttempt<T>> {
    const { workspacePath, monitorId } = scope;
    const db = storeWriter(this.store);
    const read = () =>
      monitorAcquisition(this.store, workspacePath, monitorId, targetKey);
    const decide = () => {
      const row = read();
      const now = new Date();
      // A forced tick (issue #801) treats the cadence as due. The reservation,
      // the in-flight dispatcher check and the recorded attempt time below
      // still apply, so the next unforced tick waits a full interval.
      return {
        now,
        row,
        schedule: force
          ? { due: true }
          : this.scheduleForMonitor(monitor, now, row?.attempted_at_ms),
      };
    };
    const snapshot = decide();
    if (!snapshot.schedule.due) return snapshot;

    // Outside the transaction: the first identity read can spawn `ps` on macOS.
    const reservation = createSourceReservation();
    const armed = db
      .transaction(() => {
        if (
          !canDispatch() ||
          (ephemeralSessionId !== undefined &&
            !this.canAdmitEphemeralWork(monitorId, ephemeralSessionId))
        )
          return undefined;

        const { now, schedule, row } = decide();
        if (!schedule.due) return { now, schedule };
        if (row?.dispatching) {
          // A stopped dispatcher may have entered the source before it stopped.
          if (
            !sourceDispatcherIsAlive(
              row.dispatching,
              row.reservation,
              row.attempted_at_ms,
              now.getTime(),
            )
          )
            writeMonitorAcquisition(
              this.store,
              workspacePath,
              monitorId,
              targetKey,
              now,
              null,
            );
          return {
            now,
            schedule: this.scheduleForMonitor(monitor, now, now.getTime()),
          };
        }

        const start = prepare();
        writeMonitorAcquisition(
          this.store,
          workspacePath,
          monitorId,
          targetKey,
          now,
          reservation,
          process.pid,
        );
        return { now, reservation, start, previous: row };
      })
      .immediate();
    if (!armed) return undefined;
    if (!armed.start) return { now: armed.now, schedule: armed.schedule };
    armedSourceStarts.add(armed.reservation);

    const cadence = this.cadenceForMonitor(monitor);
    const cron = cadence.kind === 'cron';
    const ownsReservation = () => read()?.reservation === armed.reservation;
    const finish = db.transaction((attemptedAt?: Date) => {
      if (!ownsReservation()) return;
      const previous = armed.previous;
      if (attemptedAt) {
        writeMonitorAcquisition(
          this.store,
          workspacePath,
          monitorId,
          targetKey,
          attemptedAt,
          null,
        );
      } else if (previous?.target_key === targetKey) {
        writeMonitorAcquisition(
          this.store,
          workspacePath,
          monitorId,
          targetKey,
          new Date(previous.attempted_at_ms),
          previous.reservation,
          previous.dispatching,
        );
      } else {
        deleteMonitorAcquisition(
          this.store,
          workspacePath,
          monitorId,
          targetKey,
        );
      }
    });
    const settle = (attemptedAt?: Date) => {
      try {
        finish.immediate(attemptedAt);
      } finally {
        // If this write failed, the next check recovers the armed row.
        armedSourceStarts.delete(armed.reservation);
      }
    };
    const dispatch = (parsed?: ParseOutcome): SourceAttempt<T> => {
      const live =
        parsed && this.matchingSourceDefinition(monitor, targetKey, parsed);
      if (
        !canDispatch() ||
        !ownsReservation() ||
        (ephemeralSessionId === undefined && !live)
      ) {
        settle();
        return undefined;
      }
      // For a pull, canDispatch confirms that monitor is still the published
      // definition. An established iterator keeps its execution snapshot while
      // reconciliation publishes any pacing or urgency edit before another pull.
      if (
        live &&
        !(continuingWatch
          ? isDeepStrictEqual(this.cadenceForMonitor(live), cadence) &&
            live.frontmatter.urgency === monitor.frontmatter.urgency &&
            live.frontmatter.urgencyMax === monitor.frontmatter.urgencyMax &&
            notifyPolicyKey(live) === notifyPolicyKey(monitor)
          : isDeepStrictEqual(live, monitor))
      ) {
        const retryAfterRevision = this.admission.definitionRevision(scope);
        settle();
        return { retryAfterRevision };
      }
      const now = new Date();
      const minute = schedulingDefaults.scheduleTickMs;
      if (
        cron &&
        !force &&
        Math.floor(now.getTime() / minute) !==
          Math.floor(armed.now.getTime() / minute)
      ) {
        settle();
        return {
          now,
          schedule: this.scheduleForMonitor(
            monitor,
            now,
            armed.previous?.attempted_at_ms,
          ),
        };
      }

      // The durable owner excludes competing starts without running plugin code under a writer.
      let result: Promise<T>;
      try {
        result = Promise.resolve(armed.start(now));
      } catch (error) {
        result = Promise.reject(
          error instanceof Error ? error : new Error(errorMessage(error)),
        );
      }
      try {
        settle(cron ? now : new Date(Math.max(now.getTime(), Date.now())));
      } catch (error) {
        void result.catch(() => undefined);
        return {
          now,
          result: Promise.reject(
            error instanceof Error ? error : new Error(errorMessage(error)),
          ),
        };
      }
      return { now, result };
    };

    if (ephemeralSessionId !== undefined) return dispatch();
    if (!this.monitorFiles) return dispatch(parseMonitorFile(monitor.filePath));
    const files = this.monitorFiles;
    return (async () => {
      let parsed: ParseOutcome;
      try {
        parsed = await files.parse(monitor.filePath, workspacePath);
      } catch (error) {
        settle();
        throw error;
      }
      return dispatch(parsed);
    })();
  }

  /**
   * Record what the monitor has already admitted, to order a later observation
   * after it (002 §1.1.7). Read it under the writer lock before the source is
   * called: work another process admits during a slow poll is not included, so
   * that poll's older result keeps its own time.
   */
  private admittedWork(
    monitorId: string,
    workspacePath: string,
    notifyState: NotifyRuntimeState,
  ): PrecedingWork {
    const heldMs = new Map<string, number>();
    for (const envelope of [
      ...(notifyState.pendingDebounce?.observations ?? []),
      ...(notifyState.pendingRollup?.observations ?? []),
      // A watched source can yield while earlier work waits for a retry.
      ...this.store
        .listMaterializationRetries({ monitorId, workspacePath })
        .map((retry) => retry.envelope),
    ]) {
      const key = envelope.observation.objectKey ?? monitorId;
      const observedMs = new Date(envelope.observedAt).getTime();
      if (observedMs > (heldMs.get(key) ?? -Infinity))
        heldMs.set(key, observedMs);
    }
    return { eventSequence: latestEventSequence(this.store), heldMs };
  }

  /** The latest observation time of one object in `preceding`. */
  private precedingObservationMs(
    monitorId: string,
    workspacePath: string,
    objectKey: string,
    preceding: PrecedingWork,
  ): number {
    return Math.max(
      preceding.heldMs.get(objectKey) ?? -Infinity,
      latestObjectEventMs(
        this.store,
        monitorId,
        workspacePath,
        objectKey,
        preceding.eventSequence,
      ),
    );
  }

  /**
   * Decide what `arrived` and held observations emit now. `observedAt` and
   * `acquiredAtMs` are the clock's own readings and drive every deadline; an
   * envelope's `observedAt` only orders its event (002 §1.1.7).
   */
  private dispatchNotify(
    monitor: MonitorDefinition,
    arrived: StoredObservationEnvelope[],
    observedAt: Date,
    stored: Pick<MonitorRuntimeState, 'notifyState' | 'lastObservationAt'>,
    acquiredAtMs?: number,
    releaseHeldDebounce = false,
  ): NotifyDispatchResult {
    const emitted: StoredObservationEnvelope[] = [];
    const notHeld: NotHeldObservation[] = [];
    let throttleDiscarded = 0;
    // Refusals made while a debounce batch was held, each with how many held
    // observations preceded it. Those held observations are older than the
    // refusal, so if an escalation later in this dispatch flushes the batch,
    // the refusal's place moves to just after them (002 §2).
    let refusedBehindHeld: { refusal: NotHeldObservation; held: number }[] = [];
    const nextState: NotifyRuntimeState = {
      ...capNotifyDeadlines(monitor, stored, Date.now()),
    };

    // Scheduled-rollup Pace mode (002 §4.4). A `rollup` monitor accumulates
    // every observation in durable `notifyState.pendingRollup` and delivers
    // nothing until the author's `window` cron fires (no per-change interrupts,
    // §4.4 step 6). It never uses the debounce/throttle/immediate paths below,
    // so it short-circuits the rest of dispatchNotify.
    //
    // Effective edits drain captured holds atomically before this dispatcher
    // runs. Dispatch never owns cancellation of a different strategy's work.
    if (monitor.frontmatter.notify?.strategy === 'rollup') {
      return this.dispatchRollup(monitor, arrived, observedAt, nextState);
    }

    if (nextState.pendingDebounce) {
      const dueAt = new Date(nextState.pendingDebounce.dueAt);
      if (releaseHeldDebounce || dueAt.getTime() <= observedAt.getTime()) {
        emitted.push(
          ...nextState.pendingDebounce.observations.map(
            hydrateStoredObservationEnvelope,
          ),
        );
        delete nextState.pendingDebounce;
      }
    }

    // Release the whole held batch ahead of its deadline, so nothing newer is
    // emitted before it (002 §4.1). The batch keeps arrival order, so a refusal
    // made while `held` observations were waiting belongs right after those
    // `held` envelopes and before the newer ones held after it.
    const releaseBatch = () => {
      if (!nextState.pendingDebounce) return;
      for (const { refusal, held } of refusedBehindHeld) {
        refusal.emittedBefore = emitted.length + held;
      }
      refusedBehindHeld = [];
      emitted.push(
        ...nextState.pendingDebounce.observations.map(
          hydrateStoredObservationEnvelope,
        ),
      );
      delete nextState.pendingDebounce;
    };

    for (const envelope of arrived) {
      // Notify timing is evaluated against the observation's *effective*
      // urgency (salience clamped into the monitor's band), not the monitor's
      // base urgency — so a source can escalate a single observation onto the
      // high-urgency debounce path (within the authored band) without changing
      // the monitor's default.
      const notify = defaultNotifyConfigForUrgency(
        envelope.effectiveUrgency,
        monitor.frontmatter.notify,
      );
      // An observation is "escalated" when source salience pushed its effective
      // urgency above the monitor's authored base (band low bound). A degenerate
      // band (bare scalar urgency) can never be escalated.
      const isEscalated =
        URGENCY_RANK[envelope.effectiveUrgency] >
        URGENCY_RANK[monitor.frontmatter.urgency];

      // Whole-batch early flush (002 §4.1): an escalated observation landing in
      // a held debounce batch flushes the ENTIRE batch — the already-held
      // observations plus this one — immediately, rather than splitting the
      // batch (splitting risks ordering confusion).
      if (isEscalated && nextState.pendingDebounce) {
        releaseBatch();
        emitted.push(envelope);
        continue;
      }

      // An immediate observation cannot overtake older held work (002 §4.1,
      // issue #883): the held batch would materialize later with older state.
      if (!notify) {
        releaseBatch();
        emitted.push(envelope);
        continue;
      }

      if (notify.strategy === 'throttle') {
        const suppressedUntil = nextState.suppressedUntil
          ? new Date(nextState.suppressedUntil)
          : null;
        if (
          suppressedUntil &&
          suppressedUntil.getTime() > observedAt.getTime()
        ) {
          // Discarded for good (002 §4.2); only counted, for explain.
          throttleDiscarded += 1;
          continue;
        }
        emitted.push(envelope);
        nextState.suppressedUntil = new Date(
          observedAt.getTime() + parseDuration(notify['suppress-for']),
        ).toISOString();
        continue;
      }

      // `rollup` monitors are dispatched entirely by `dispatchRollup` and never
      // reach this loop, so the only remaining strategy here is `debounce`.
      // This narrows the union (excluding `rollup`) so `settle-for` is typed.
      if (notify.strategy !== 'debounce') {
        continue;
      }

      // Hold acceptance (002 §4.7): an envelope that cannot be serialized never
      // joins the batch, so the state write below cannot fail on it and the
      // batch's other observations are unaffected.
      const notHeldMessage = notHeldReason(envelope, 'debounce');
      if (notHeldMessage !== undefined) {
        const refusal: NotHeldObservation = {
          observation: envelope.observation,
          message: notHeldMessage,
          emittedBefore: emitted.length,
        };
        notHeld.push(refusal);
        const held = nextState.pendingDebounce?.observations.length ?? 0;
        if (held > 0) refusedBehindHeld.push({ refusal, held });
        continue;
      }

      if (nextState.pendingDebounce) {
        nextState.pendingDebounce = {
          observations: [
            ...nextState.pendingDebounce.observations.map(
              hydrateStoredObservationEnvelope,
            ),
            envelope,
          ],
          dueAt: new Date(
            Math.max(
              new Date(nextState.pendingDebounce.dueAt).getTime(),
              (acquiredAtMs ?? observedAt.getTime()) +
                parseDuration(notify['settle-for']),
            ),
          ).toISOString(),
        };
        continue;
      }

      nextState.pendingDebounce = {
        observations: [envelope],
        dueAt: new Date(
          (acquiredAtMs ?? observedAt.getTime()) +
            parseDuration(notify['settle-for']),
        ).toISOString(),
      };
    }

    // Forced release (issue #801): the batch this dispatch built or extended
    // materializes now rather than at `dueAt`, exactly as the escalation flush
    // above would release it.
    if (releaseHeldDebounce) releaseBatch();

    return { emitted, nextState, notHeld, throttleDiscarded };
  }

  /**
   * Scheduled-rollup Pace mode dispatch (002 §4.4). On each tick:
   *
   * 1. **Accumulate** every new observation into the durable
   *    `notifyState.pendingRollup` batch (no `dueAt` reset — the flush time is
   *    schedule-driven, not settle-driven). Persisted across restarts (§4.4
   *    step 1, BP1) because `notifyState` is serialized into
   *    `monitor_state.notify_state`.
   * 2. **Evaluate** the author's `window` cron against `observedAt` in the
   *    configured `timezone` (default UTC). The window fires at most once per
   *    minute (002 §4.4 step 2), guarded by `rollupLastFiredMinute` — an
   *    epoch-minute integer persisted independently of `pendingRollup` so the
   *    guard survives a flush.
   * 3. **Flush** the whole batch as the emitted set and clear accumulation iff
   *    the window matches AND the batch is non-empty. An empty window produces
   *    no delivery (§4.4 step 3 — no empty pings).
   *
   * Observations that arrive on the same tick the window fires are included in
   * that window's delivery (they were produced at-or-before this opening).
   * Each accumulated observation becomes its own `monitor_events` row downstream
   * (§4.4 step 4), so the full event history is queryable.
   */
  private dispatchRollup(
    monitor: MonitorDefinition,
    arrived: StoredObservationEnvelope[],
    observedAt: Date,
    nextState: NotifyRuntimeState,
  ): NotifyDispatchResult {
    const notify = monitor.frontmatter.notify;
    // Defensive: this method is only reached for rollup monitors, but narrow
    // the discriminated union so `window`/`timezone` are accessible.
    if (notify?.strategy !== 'rollup') {
      return { emitted: [], nextState, notHeld: [] };
    }

    // 1. Accumulate. Hydrate any restart-persisted envelopes (backfilling
    // `effectiveUrgency` per 002 §3 / issue #109) so a batch that survived a
    // daemon restart materializes with a valid urgency, then append this tick's
    // new observations.
    const held = (nextState.pendingRollup?.observations ?? []).map(
      hydrateStoredObservationEnvelope,
    );

    // 2. Evaluate the delivery window with a once-per-minute deduplication
    // guard (002 §4.4 step 2): `cronMatchesDate` returns true for every
    // timestamp within the matching minute, so we compare the current
    // epoch-minute to `rollupLastFiredMinute` to prevent a second flush
    // within the same minute when ticks are sub-minute.
    const currentMinute = epochMinute(observedAt.getTime());
    const windowFires =
      cronMatchesDate(notify.window, observedAt, notify.timezone ?? 'UTC') &&
      nextState.rollupLastFiredMinute !== currentMinute;

    if (windowFires) {
      // Record the minute we fired so a same-minute tick does not re-flush. A
      // slow poll can return after a later minute fired; keep that marker, or
      // the later minute fires twice. A marker ahead of the clock itself is a
      // step back instead, and is replaced (002 §2.1).
      const lastFired = nextState.rollupLastFiredMinute;
      if (
        lastFired === undefined ||
        lastFired < currentMinute ||
        lastFired > epochMinute(Date.now())
      )
        nextState.rollupLastFiredMinute = currentMinute;
    }

    // 3. Flush iff the window fires AND the batch is non-empty; an empty window
    // produces no delivery (§4.4 step 3). Observations arriving on the firing
    // tick go straight to materialization and are never held.
    if (windowFires && held.length + arrived.length > 0) {
      delete nextState.pendingRollup;
      return { emitted: [...held, ...arrived], nextState, notHeld: [] };
    }

    // Otherwise keep accumulating silently — no per-change interrupts (§4.4
    // step 6). Hold acceptance (002 §4.7): an arriving envelope that cannot be
    // serialized never joins the batch; its serializable siblings keep their
    // order. Persist the batch (durable accumulation, §4.4 step 1) only when
    // there is something to hold; an empty window with nothing accumulated
    // leaves `pendingRollup` absent.
    const notHeld: NotHeldObservation[] = [];
    const accumulated = [...held];
    for (const envelope of arrived) {
      const message = notHeldReason(envelope, 'rollup');
      if (message === undefined) accumulated.push(envelope);
      // A window that does not fire emits nothing, so nothing precedes it.
      else
        notHeld.push({
          observation: envelope.observation,
          message,
          emittedBefore: 0,
        });
    }
    if (accumulated.length > 0) {
      nextState.pendingRollup = { observations: accumulated };
    } else {
      delete nextState.pendingRollup;
    }
    return { emitted: [], nextState, notHeld };
  }

  /**
   * Stage one observation's event, recipient projections, cursor seeds and
   * snapshot inside the caller's span transaction (the event insert uses its
   * own nested savepoint in `store.ts`; the outer transaction commits). It
   * neither commits nor invokes Interpret: optional Interpret runs only after
   * that commit, in `interpretMaterializedObservation`.
   */
  private materializeObservation(input: ProcessObservationInput) {
    const rendered = this.renderObservationEvent(input);
    if (!rendered) return null;
    const event = this.store.insertEvent(
      rendered.event,
      rendered.baseline,
      // Ephemeral-monitor projection isolation (007 §4.6): restrict projection to
      // the declaring session so its events never reach a sibling lead session.
      input.restrictToSessionId !== undefined
        ? { restrictToSessionId: input.restrictToSessionId }
        : undefined,
    );
    return { event, diffText: rendered.diffText };
  }

  /**
   * Deterministically render one observation into the shared event row it
   * becomes, without writing it. Admission writes it with
   * {@link RuntimeStore.insertEvent}; a retained retry hands the same
   * rendering to {@link RuntimeStore.completeMaterializationRetry}, so a
   * drained retry produces exactly the event its span would have (002 §2.7).
   * Returns `null` for an observation its payload gate suppresses.
   */
  private renderObservationEvent(input: ProcessObservationInput): {
    event: Omit<MonitorEventRecord, 'id'>;
    baseline: { previousContent: string | null };
    diffText: string | null;
  } | null {
    const objectKey = input.observation.objectKey ?? input.monitor.id;

    // ── Shape stage (G15, 002 §1.1.4–§1.1.6) ──────────────────────────────
    // Runs on the shared side of the seam, BEFORE Diff. When the monitor
    // declares `shape`, render the shaped snapshot (the source's raw facts +
    // the derived facts computed at the injected `now`) into a stable, diffable
    // artifact, and diff THAT artifact — never the raw source. The injected
    // `now` is the tick clock (`observedAt`); no ambient `Date.now()` is read.
    // An `observedAt` moved up after a clock step can pass the acquisition, which
    // then is the clock's own reading (002 §1.1.7).
    const now = new Date(
      Math.min(
        input.observedAt.getTime(),
        input.acquiredAtMs ?? input.observedAt.getTime(),
      ),
    );
    const shaped = shapeObservation(input.observation, now, {
      shape: input.monitor.frontmatter.shape,
      payload: input.monitor.frontmatter.payload,
    });
    // Defensive guard: suppressed observations are pre-filtered in ingest()
    // BEFORE dispatchNotify, so this branch should not be reached in normal
    // operation. Retained as a safety net for any future call sites.
    if (shaped.suppressed) return null;

    const effectiveSnapshotText = shaped.snapshotText;

    // An empty snapshot is an observed empty object. Only null/undefined mean
    // no snapshot; deletion deltas must still use the prior durable baseline.
    const previousSnapshot =
      effectiveSnapshotText != null
        ? this.store.latestSnapshot(
            input.monitor.id,
            objectKey,
            input.workspacePath ?? null,
          )
        : null;

    // The object's declared change-detection strategy (issue #437), read from
    // the raw observation's `snapshot` metadata so `strategy: json-diff`
    // renders a structural diffText instead of a compact-JSON line diff.
    const strategy = changeDetectionStrategyOf(input.observation.snapshot);
    const diffText =
      effectiveSnapshotText != null && previousSnapshot
        ? buildDiff(previousSnapshot.content, effectiveSnapshotText, strategy)
        : null;

    return {
      event: {
        workspacePath: input.workspacePath ?? null,
        monitorId: input.monitor.id,
        sourceName: input.sourceName,
        urgency: input.effectiveUrgency,
        // The delivered headline is the monitor's AUTHORED name when it has one
        // (002 §5.4, issue #449). A source title is written from the source's
        // point of view and often embeds a configuration detail — `command-poll`
        // interpolates its `objectKey`, which defaults to the joined argv, so an
        // unnamed jq-heavy poller announced itself with ~400 characters of its
        // own implementation. The author's `name` is the one human-written string
        // that says what the monitor is FOR, so it wins. Fallback when `name` is
        // absent: the source-provided title, unchanged. The source title is never
        // lost — it remains the `summary` below (sources set both), and the raw
        // command stays in `payload.command` / `objectKey` for debugging.
        title: input.monitor.frontmatter.name ?? input.observation.title,
        body: input.observation.body ?? input.monitor.instructions,
        summary:
          input.observation.summary ??
          input.observation.body ??
          input.observation.title,
        payload: shaped.payload ?? input.observation.payload ?? {},
        snapshotMetadata: input.observation.snapshot ?? {},
        snapshotText: effectiveSnapshotText ?? null,
        // The SHARED object-level diff (against the latest stored snapshot) for
        // `events list`/history display (002 §5.2). The PER-RECIPIENT delta is
        // computed inside insertEvent's projection loop and recorded on each
        // session's session_event_state.diff_text (G10, 002 §1.1.2).
        diffText,
        objectKey,
        // Persist the author-declared baseline strategy on the shared event so
        // the per-recipient `net` collapse can run at claim time without
        // re-scanning monitor definitions (G10 PR-B, 002 §1.1.7). Defaults to
        // `incremental` when the monitor omits the field.
        baselineStrategy: input.monitor.frontmatter.baselineStrategy,
        // Only affirmative permission in the captured revision can authorize wake;
        // older retained observations may lack the field.
        wakeOnDelivery: permitsWake(input.monitor.frontmatter.wakeOnDelivery),
        // The definition-content fingerprint (issue #451) — computed from
        // `input.monitor`, the SAME per-observation snapshot `urgency`/`title`/
        // `body` above were captured from, never a live re-scan.
        definitionFingerprint: definitionFingerprint(input.monitor),
        // Make the source-agnostic changeKind queryable without each source having
        // to duplicate it into its own queryScope.
        queryScope: {
          ...(input.observation.queryScope ?? {}),
          ...(input.observation.changeKind
            ? { changeKind: input.observation.changeKind }
            : {}),
        },
        tags: input.monitor.frontmatter.tags ?? [],
        createdAt: input.observedAt,
        acquiredAt:
          input.acquiredAtMs === undefined
            ? null
            : new Date(input.acquiredAtMs),
      },
      // The object's snapshot state immediately BEFORE this event — used to seed
      // a first-time recipient's cursor so it hears only changes AFTER it
      // registered (decided semantics Q1; backward-compat with the single-baseline
      // diff above when there is one recipient at the shared baseline).
      baseline: { previousContent: previousSnapshot?.content ?? null },
      diffText,
    };
  }

  /**
   * Drive the per-recipient Interpret stage (G14, 002 §1.1.8) over every lead
   * session the just-materialized `event` projected into. For each recipient the
   * adapter reads the per-recipient delta and either delivers a cheap digest or
   * suppresses the projection as not-substantive; every verdict is recorded on
   * `session_event_state` so "why nothing fired" is inspectable via
   * `monitor explain` (002 §10.7, capability C12).
   *
   * Best-effort: an adapter rejection (tool missing / errors / times out) MUST
   * NOT drop the underlying delta — the projection stays deliverable as the
   * deterministic `rendered` artifact and the failure is recorded (`failed`).
   */
  private async runInterpret(
    monitor: MonitorDefinition,
    event: { id: string; diffText: string | null; snapshotText: string | null },
    diffText: string | null,
    sessionIds = this.store.projectedSessionIdsForLastEvent(),
  ): Promise<void> {
    const adapter = this.interpretAdapter;
    if (!adapter) return;
    if (sessionIds.length === 0) return;

    // The per-recipient delta (G10, 002 §1.1.2): each recipient is judged on the
    // diff it actually computed against ITS OWN baseline cursor (recorded on
    // session_event_state.diff_text), falling back to the shared event diff, then
    // the full artifact at a baseline. Recipients sharing the same delta get ONE
    // adapter call (same input → same verdict, no redundant tool round-trips).
    // When recipients are co-registered at the same baseline their deltas are
    // identical, so this collapses to exactly today's single shared call (the
    // G14 behavior PR-A must not change).
    const sharedFallback = diffText ?? event.snapshotText ?? '';
    // Fetch all per-recipient diffs for every projected session in ONE query
    // (avoids the N+1 pattern of calling perRecipientDiffsForSession once per
    // recipient in the loop below). (G10, 002 §1.1.2; Copilot review: comment 3.)
    const allRecipientDiffs = this.store.perRecipientDiffsForAllSessions(
      sessionIds,
      event.id,
    );
    const criteria = monitor.instructions;

    // Group recipients by their distinct delta so the adapter runs once per
    // distinct input, not once per recipient.
    const sessionsByDelta = new Map<string, string[]>();
    for (const sessionId of sessionIds) {
      const delta = allRecipientDiffs.get(sessionId) ?? sharedFallback;
      const bucket = sessionsByDelta.get(delta);
      if (bucket) bucket.push(sessionId);
      else sessionsByDelta.set(delta, [sessionId]);
    }

    for (const [delta, deltaSessionIds] of sessionsByDelta) {
      let result: Awaited<ReturnType<typeof adapter.interpret>> | undefined;
      let errorMessage: string | undefined;
      try {
        result = await adapter.interpret({
          delta,
          criteria,
          monitorId: monitor.id,
        });
      } catch (interpretError) {
        // Best-effort fallback (PP4, AP3): record the failure and leave every
        // projection deliverable as the deterministic `rendered` artifact.
        errorMessage =
          interpretError instanceof Error
            ? interpretError.message
            : String(interpretError);
      }

      for (const sessionId of deltaSessionIds) {
        if (errorMessage !== undefined) {
          this.store.recordInterpretDecision(sessionId, event.id, {
            decision: 'failed',
            reason: errorMessage,
          });
        } else if (result?.decision === 'suppress') {
          this.store.recordInterpretDecision(sessionId, event.id, {
            decision: 'suppress',
            reason: result.reason,
          });
        } else if (result?.decision === 'deliver') {
          this.store.recordInterpretDecision(sessionId, event.id, {
            decision: 'deliver',
            digest: result.digest,
          });
        }
      }
    }
  }
}
