import type {
  AgentMonitorRuntime,
  AgentSessionRecord,
  DeliveryClaim,
  DeliveryEventSummary,
  DeliveryReservation,
  EphemeralMonitorRecord,
  HookDeliveryDiagnosis,
  MaterializationRetryRepairResult,
  MaterializationRetrySummary,
  MonitorDoctorReport,
  MonitorEventRecord,
  MonitorExplainReport,
  ObservationHistoryRecord,
  RuntimeStatus,
  RuntimeTickResult,
  UnretainedObservationLoss,
  VerifyArtifactRecord,
} from '@agentmonitors/core';
import { z } from 'zod';
import type { CodexSessionDeliveryStatus } from './codex-delivery.js';
import {
  isMaterializationRetrySummary,
  normalizeUnretainedObservationLoss,
  retryErrorForDisplay,
} from './retry-diagnostics.js';

// The daemon serializes Dates to ISO strings. Decode only fields whose contract
// promises a Date, leaving source payloads, summaries and other strings alone.
const timestamp = z.iso.datetime().transform((value) => new Date(value));
const urgency = z.enum(['low', 'normal', 'high']);
const sessionRole = z.enum(['lead', 'subagent']);
const sessionStatus = z.enum(['active', 'suspended', 'dormant']);
const lifecycle = z.enum(['turn-interruptible', 'turn-idle', 'post-compact']);
const deliveryState = z.enum(['unread', 'claimed', 'acknowledged']);
const strings = z.array(z.string());

/** What the daemon's most recently finished tick could not run. @internal */
export interface LastTickReport {
  completedAt: string;
  /** Set when the whole tick threw, so no monitor result exists. */
  failure?: string;
  skipped: { monitorId: string; reason: string }[];
  errored: { monitorId: string; message: string }[];
}

const lastTickReply: z.ZodType<LastTickReport> = z.looseObject({
  completedAt: z.string(),
  failure: z.string().exactOptional(),
  skipped: z.array(
    z.looseObject({ monitorId: z.string(), reason: z.string() }),
  ),
  errored: z.array(
    z.looseObject({ monitorId: z.string(), message: z.string() }),
  ),
});

/** @internal */
export interface DaemonStatusResult extends RuntimeStatus {
  /** Absent before the first tick finishes, and from older daemons. */
  lastTick?: LastTickReport;
  /** Process answering the request and its configured reap window (0 disables it). */
  pid?: number;
  reapAfterMs?: number;
  /** Workspace the daemon's observation loop serves. */
  workspacePath?: string;
  /** Database the daemon opened at startup. */
  dbPath?: string;
}

/**
 * What the answering daemon serves. Either field is absent for a server composed
 * without it.
 * @internal
 */
export const scopeReply = z.looseObject({
  workspacePath: z.string().exactOptional(),
  dbPath: z.string().exactOptional(),
});

/** @internal */
export const statusReply: z.ZodType<DaemonStatusResult> = z.looseObject({
  sessions: z.number(),
  activeSessions: z.number(),
  // Older daemons predate suspension.
  suspendedSessions: z.number().default(0),
  dormantSessions: z.number(),
  events: z.number(),
  // Older daemons predate these process-local facts.
  pid: z.number().exactOptional(),
  reapAfterMs: z.number().exactOptional(),
  workspacePath: z.string().exactOptional(),
  dbPath: z.string().exactOptional(),
  lastTick: lastTickReply.exactOptional(),
});

/** @internal */
export const sessionReply: z.ZodType<AgentSessionRecord> = z.looseObject({
  id: z.string(),
  transportBinding: z
    .looseObject({
      controlSocketPath: z.string(),
      threadId: z.string(),
    })
    .exactOptional(),
  adapter: z.string(),
  hostSessionId: z.string(),
  agentIdentity: z.string(),
  role: sessionRole,
  workspacePath: z.string().exactOptional(),
  hookStatePath: z.string(),
  hostProcess: z
    .discriminatedUnion('kind', [
      z.looseObject({
        kind: z.literal('identified'),
        pid: z.number(),
        startTime: z.string(),
        surface: z.string().exactOptional(),
        observedAt: timestamp,
      }),
      z.looseObject({
        kind: z.literal('unknown'),
        reason: z.string(),
        observedAt: timestamp,
      }),
    ])
    .exactOptional(),
  status: sessionStatus,
  baselineAt: timestamp,
  lastActiveAt: timestamp,
  lastRecapAt: timestamp.exactOptional(),
  dormantAt: timestamp.exactOptional(),
  suspendedAt: timestamp.exactOptional(),
  suspensionExpiresAt: timestamp.exactOptional(),
  endedAt: timestamp.exactOptional(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** @internal */
export const eventReply: z.ZodType<MonitorEventRecord> = z.looseObject({
  id: z.string(),
  workspacePath: z.string().nullable(),
  monitorId: z.string(),
  sourceName: z.string(),
  urgency,
  title: z.string(),
  body: z.string(),
  summary: z.string(),
  payload: z.unknown(),
  snapshotMetadata: z.unknown(),
  snapshotText: z.string().nullable(),
  diffText: z.string().nullable(),
  objectKey: z.string().nullable(),
  baselineStrategy: z.enum(['incremental', 'net']).nullable(),
  definitionFingerprint: z.string().nullable().exactOptional(),
  queryScope: z.record(z.string(), z.union([z.string(), strings])),
  tags: strings,
  tagsError: z.string().exactOptional(),
  createdAt: timestamp,
  acquiredAt: timestamp.nullable().exactOptional(),
  deliveryState: deliveryState.exactOptional(),
  wakeOnDelivery: z.boolean().exactOptional(),
  messageState: z
    .enum(['pending', 'delivered', 'resurfaced', 'needs-attention', 'acked'])
    .exactOptional(),
});

/** @internal */
export const messagePostReply: z.ZodType<
  ReturnType<AgentMonitorRuntime['postMessage']>
> = z.looseObject({
  eventId: z.string(),
  hookStateRefreshError: z.string().exactOptional(),
});

/** @internal */
export const verifyArtifactReply: z.ZodType<VerifyArtifactRecord> =
  z.looseObject({
    runId: z.string(),
    ownerSessionId: z.string(),
    workspacePath: z.string(),
    monitorId: z.string(),
    objectKey: z.string(),
    registeredAt: timestamp,
    cleanupRequestedAt: timestamp.nullable(),
    cleanupCause: z.enum(['owner-request', 'owner-inactive']).nullable(),
  });

const deliveryCounts = z.looseObject({
  unread: z.number(),
  claimed: z.number(),
  acknowledged: z.number(),
  netSuppressed: z.number().exactOptional(),
});
const unreadCounts = z.looseObject({
  low: z.number(),
  normal: z.number(),
  high: z.number(),
  total: z.number(),
});
/** @internal */
export const deliveryEventReply: z.ZodType<DeliveryEventSummary> =
  z.looseObject({
    eventId: z.string(),
    workspacePath: z.string().nullable().exactOptional(),
    monitorId: z.string(),
    title: z.string(),
    summary: z.string(),
    urgency,
    createdAt: z.string(),
    body: z.string(),
    objectDetail: z.string().exactOptional(),
    diffText: z.string().exactOptional(),
    currentValue: z.string().exactOptional(),
    currentValueTruncated: z.boolean().exactOptional(),
    newerEvent: z
      .looseObject({ eventId: z.string(), summary: z.string() })
      .exactOptional(),
    wakeOnDelivery: z.boolean().exactOptional(),
  });
/** @internal */
export const deliveryClaimReply: z.ZodType<DeliveryClaim> = z.looseObject({
  sessionId: z.string(),
  mode: z.enum(['delivery', 'recap']),
  urgency: urgency.exactOptional(),
  lifecycle,
  message: z.string(),
  unreadCounts,
  events: z.array(deliveryEventReply),
  coalescedReminder: z.string().exactOptional(),
  coalescedNormalCount: z.number().exactOptional(),
});

/** The 0.13.1 daemon returned only the ID and claim. @internal */
export type DaemonDeliveryReservation = Pick<
  DeliveryReservation,
  'reservationId' | 'claim'
> &
  Partial<Pick<DeliveryReservation, 'canWake' | 'expiresAt'>>;

/** @internal */
export const deliveryReservationReply: z.ZodType<DaemonDeliveryReservation> =
  z.looseObject({
    reservationId: z.string(),
    claim: deliveryClaimReply,
    canWake: z.boolean().exactOptional(),
    expiresAt: z.number().exactOptional(),
  });

/** @internal */
export const hookDiagnosisReply: z.ZodType<
  HookDeliveryDiagnosis & { workspacePath?: string }
> = z.looseObject({
  sessionId: z.string(),
  lifecycle,
  workspacePath: z.string().exactOptional(),
  unreadCounts,
  holds: z.array(
    z.looseObject({
      urgency,
      reason: z.enum([
        'settle-window',
        'no-new-work',
        'already-claimed',
        'coalesced-until-ack',
        'reserved-in-flight',
      ]),
      unreadCount: z.number(),
      pendingCount: z.number(),
      leasedCount: z.number().exactOptional(),
      settleRemainingMs: z.number().exactOptional(),
      claimedEventIds: strings.exactOptional(),
      message: z.string(),
    }),
  ),
});

/** @internal */
export const historyReply: z.ZodType<ObservationHistoryRecord> = z.looseObject({
  id: z.string(),
  monitorId: z.string(),
  workspacePath: z.string().nullable(),
  sourceName: z.string(),
  observationData: z.record(z.string(), z.unknown()),
  result: z.enum([
    'triggered',
    'suppressed',
    'no-change',
    'no-files-matched',
    'errored',
    'rebaselined',
  ]),
  createdAt: timestamp,
});

const retryRecord = z
  .object({
    id: z.string(),
    status: z.enum(['pending', 'terminal']),
    attemptCount: z.number(),
    nextAttemptAt: timestamp.nullable(),
    lastError: z.string().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .transform((record) => ({
    ...record,
    lastError: retryErrorForDisplay(record.lastError),
  }));

const retrySummary = z.object({
  pending: z.number(),
  terminal: z.number(),
  bytes: z.number(),
  records: z.array(retryRecord),
});

/** @internal */
export const retryRepairReply: z.ZodType<MaterializationRetryRepairResult> =
  z.object({
    outcome: z.enum(['rearmed', 'skipped', 'verify-artifact-cleanup']),
    retry: retryRecord,
  });

const monitorIdentity = z.looseObject({
  id: z.string(),
  displayName: z.string(),
  sourceName: z.string(),
  urgency,
});
const explainStage = z.enum([
  'definition',
  'scheduling',
  'observation',
  'notify',
  'materialization',
  'delivery',
]);
const explainVerdict = z.enum(['ok', 'pending', 'healthy', 'failure']);
const projection = z.looseObject({
  eventId: z.string(),
  sessionId: z.string(),
  sessionRole,
  sessionStatus,
  deliveryState,
  workspacePath: z.string().nullable(),
  createdAt: timestamp,
  firstNotifiedAt: timestamp.exactOptional(),
  lastClaimAt: timestamp.exactOptional(),
  lastClaimLifecycle: z.string().exactOptional(),
  acknowledgedAt: timestamp.exactOptional(),
  diffText: z.string().exactOptional(),
  interpretDecision: z.enum(['deliver', 'suppress', 'failed']).exactOptional(),
  interpretReason: z.string().exactOptional(),
  interpretDigest: z.string().exactOptional(),
  netSuppressed: z.boolean().exactOptional(),
});
/** @internal */
export const explainReply: z.ZodType<
  MonitorExplainReport & { workspacePath?: string }
> = z.looseObject({
  monitorId: z.string(),
  workspacePath: z.string().exactOptional(),
  generatedAt: timestamp,
  monitor: monitorIdentity.extend({ filePath: z.string() }).exactOptional(),
  stages: z.array(
    z
      .looseObject({
        id: explainStage,
        label: z.string(),
        status: explainVerdict,
        reason: z.string(),
        details: z.record(z.string(), z.unknown()).exactOptional(),
      })
      .transform((stage) =>
        stage.id === 'materialization' &&
        isMaterializationRetrySummary(stage.details)
          ? { ...stage, details: retrySummary.parse(stage.details) }
          : stage,
      ),
  ),
  verdict: z.looseObject({
    status: explainVerdict,
    stage: explainStage,
    reason: z.string(),
  }),
  observations: z.array(historyReply),
  events: z.array(eventReply),
  projections: z.array(projection),
  leadSessions: z.array(sessionReply),
  materializationRetries: retrySummary.exactOptional(),
});

/** @internal */
export const tickReply: z.ZodType<RuntimeTickResult> = z.looseObject({
  evaluatedMonitors: strings,
  emittedEventIds: strings,
  erroredObservations: z.array(
    z.looseObject({ monitorId: z.string(), message: z.string() }),
  ),
  skippedMonitors: z.array(
    z.union([
      z.looseObject({ monitorId: z.string(), nextDueAt: timestamp }),
      z.looseObject({ monitorId: z.string(), waitingForCron: z.literal(true) }),
      z.looseObject({ monitorId: z.string(), validationError: z.string() }),
    ]),
  ),
});

/** @internal */
export const ephemeralMonitorReply: z.ZodType<EphemeralMonitorRecord> =
  z.looseObject({
    id: z.string(),
    sessionId: z.string(),
    workspacePath: z.string().nullable(),
    sourceName: z.string(),
    scope: z.record(z.string(), z.unknown()),
    urgency,
    urgencyMax: urgency,
    instruction: z.string(),
    displayName: z.string().exactOptional(),
    status: z.enum(['active', 'reaped']),
    createdAt: timestamp,
    updatedAt: timestamp,
    reapedAt: timestamp.exactOptional(),
  });

/** @internal */
export type CliDoctorReport = MonitorDoctorReport & {
  codexDelivery?: readonly CodexSessionDeliveryStatus[];
  /** Version of the process serving this report; older daemons omit it. */
  daemonVersion?: string;
  /** Paths resolved in the serving process, absent on older daemons. */
  daemonDataRoot?: string;
  daemonBinary?: string;
  /** Startup database locator for the connection that produced this report. */
  daemonDbPath?: string;
  /** Workspace the serving daemon observes for, absent on older daemons. */
  daemonWorkspacePath?: string;
};

/** A reply can predate scope confirmation, which the client checks before use. @internal */
export type DoctorWireReport = Omit<CliDoctorReport, 'workspacePath'> & {
  workspacePath?: string;
};

const codexDeliveryStatus = z.looseObject({
  hostSessionId: z.string(),
  attachment: z.enum(['shared daemon', 'unknown']),
  delivery: z.enum(['push available', 'push unavailable']),
  turnState: z.enum(['active', 'idle']).exactOptional(),
  verifiedAt: z.string().exactOptional(),
  reason: z.string().exactOptional(),
  hostMode: z
    .looseObject({
      mode: z.enum(['shared-daemon', 'embedded', 'unknown']),
      cause: z.string().exactOptional(),
      fix: z.string().exactOptional(),
    })
    .exactOptional(),
});

const monitorWork = z.object({
  materializationRetries: retrySummary.exactOptional(),
  unretainedObservationLoss: z.unknown().exactOptional(),
});
function decodeMonitorLoss<T extends { unretainedObservationLoss?: unknown }>({
  unretainedObservationLoss,
  ...metadata
}: T) {
  const loss = normalizeUnretainedObservationLoss(unretainedObservationLoss);
  return loss ? { ...metadata, unretainedObservationLoss: loss } : metadata;
}

function hasMonitorWork(group: {
  materializationRetries?: MaterializationRetrySummary;
  unretainedObservationLoss?: UnretainedObservationLoss;
}): boolean {
  return (
    group.materializationRetries !== undefined ||
    group.unretainedObservationLoss !== undefined
  );
}

/** Filter after decoding so each work group keeps its wire key order. @internal */
export function removeEmptyMonitorWork(report: DoctorWireReport): void {
  if (report.orphanedMonitorWork !== undefined) {
    report.orphanedMonitorWork =
      report.orphanedMonitorWork.filter(hasMonitorWork);
  }
  if (report.ephemeralMonitorWork !== undefined) {
    report.ephemeralMonitorWork =
      report.ephemeralMonitorWork.filter(hasMonitorWork);
  }
}

const heldNotifyWork = z.looseObject({
  monitorId: z.string(),
  strategy: z.enum(['debounce', 'rollup']),
  observations: z.number(),
  blockedByDefinition: z.boolean(),
  releaseBarrier: z.enum([
    'none',
    'definition-rejected',
    'source-unavailable',
    'owner-inactive',
    'declaration-retired',
    'workspace-mismatch',
    'declaration-invalid',
    'retained-work',
    'capture-invalid',
  ]),
  reason: z.string(),
  dueAt: z.string().exactOptional(),
  overdue: z.boolean().exactOptional(),
  window: z.string().exactOptional(),
  timezone: z.string().exactOptional(),
});

/** @internal */
export const doctorReply: z.ZodType<DoctorWireReport> = z.looseObject({
  generatedAt: timestamp,
  daemonVersion: z.string().exactOptional(),
  daemonDataRoot: z.string().exactOptional(),
  daemonBinary: z.string().exactOptional(),
  daemonDbPath: z.string().exactOptional(),
  daemonWorkspacePath: z.string().exactOptional(),
  monitorsDir: z.string(),
  workspacePath: z.string().exactOptional(),
  monitorsDirExists: z.boolean(),
  monitors: z.array(
    monitorIdentity
      .extend({
        ...monitorWork.shape,
        valid: z.boolean(),
        validationError: z.string().exactOptional(),
        lastObservedAt: timestamp.exactOptional(),
        neverObserved: z.boolean(),
        due: z.boolean(),
        nextDueAt: timestamp.exactOptional(),
        cadence: z.string(),
        pollLimit: z
          .looseObject({
            intervalMs: z.number(),
            pollMs: z.number(),
            effectiveMs: z.number(),
          })
          .exactOptional(),
        lastEventAt: timestamp.exactOptional(),
        delivery: deliveryCounts,
        filePath: z.string().exactOptional(),
        observationError: z.string().exactOptional(),
        sourceHealth: z
          .object({
            // A newer daemon's severity must not reject the whole report.
            severity: z.enum(['failure', 'warning']).catch('warning'),
            message: z.string(),
          })
          .exactOptional(),
      })
      .transform(({ unretainedObservationLoss, ...monitor }) => {
        const loss = normalizeUnretainedObservationLoss(
          unretainedObservationLoss,
        );
        return loss ? { ...monitor, unretainedObservationLoss: loss } : monitor;
      }),
  ),
  orphanedMonitorWork: z
    .array(
      monitorWork.extend({
        monitorId: z.string(),
        // Older daemons omit monitorKind for definition-backed work.
        monitorKind: z
          .unknown()
          .optional()
          .transform((kind) =>
            kind === 'ephemeral' ? 'ephemeral' : 'persistent',
          ),
      }),
    )
    .transform((groups) => groups.map(decodeMonitorLoss))
    .exactOptional(),
  ephemeralMonitorWork: z
    .array(
      monitorWork.extend({
        monitorId: z.string(),
        sessionId: z.string(),
        validationError: z.string().exactOptional(),
      }),
    )
    .transform((groups) => groups.map(decodeMonitorLoss))
    .exactOptional(),
  heldNotifyWork: z.array(heldNotifyWork).exactOptional(),
  heldNotifyDispositions: z
    .array(
      z.looseObject({
        monitorId: z.string(),
        disposition: z.enum(['discarded-on-cancel', 'discarded-on-retirement']),
        recordedAt: z.string(),
        observations: z.number(),
      }),
    )
    .exactOptional(),
  notifyStateErrors: z
    .array(
      z.looseObject({
        monitorId: z.string(),
        workspacePath: z.string(),
        error: z.string(),
      }),
    )
    .exactOptional(),
  eventTagErrors: z
    .array(
      z.looseObject({
        eventId: z.string(),
        monitorId: z.string(),
        workspacePath: z.string().nullable(),
        error: z.string(),
      }),
    )
    .exactOptional(),
  invalidCount: z.number(),
  duplicateIds: z.array(z.looseObject({ id: z.string(), filePaths: strings })),
  parseErrors: z.array(z.looseObject({ id: z.string(), error: z.string() })),
  leadSessions: z.array(sessionReply),
  hasLeadSession: z.boolean(),
  codexDelivery: z.array(codexDeliveryStatus).exactOptional(),
});
