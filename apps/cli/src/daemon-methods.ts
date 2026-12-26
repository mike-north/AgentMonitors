import {
  postMessageInputSchema,
  isVerifyScratchObjectKey,
  type AgentMonitorRuntime,
  type AgentSessionRole,
  type DeliveryLifecycle,
  type Urgency,
  type VerifyArtifactCleanupResult,
} from '@agentmonitors/core';
import { z } from 'zod';
import type { CodexSessionDeliveryStatus } from './codex-delivery.js';
import { getCliVersion, loadedCliPath } from './cli-version.js';
import { resolveDataRoot, resolvePathIdentity } from './workspace-paths.js';
import {
  deliveryClaimReply,
  deliveryEventReply,
  deliveryReservationReply,
  doctorReply,
  ephemeralMonitorReply,
  eventReply,
  explainReply,
  historyReply,
  hookDiagnosisReply,
  messagePostReply,
  removeEmptyMonitorWork,
  retryRepairReply,
  sessionReply,
  scopeReply,
  statusReply,
  type LastTickReport,
  tickReply,
  verifyArtifactReply,
} from './daemon-replies.js';
import { withEffectiveCadence } from './effective-cadence.js';

const sessionRoleValues = ['lead', 'subagent'] as const;
const urgencyValues = ['low', 'normal', 'high'] as const;
const deliveryLifecycleValues = [
  'turn-interruptible',
  'turn-idle',
  'post-compact',
] as const;
const sessionRoleSchema = z.enum(
  sessionRoleValues satisfies readonly AgentSessionRole[],
);
const urgencySchema = z.enum(urgencyValues satisfies readonly Urgency[]);
const deliveryLifecycleSchema = z.enum(
  deliveryLifecycleValues satisfies readonly DeliveryLifecycle[],
);
const openSessionParamsSchema = z.object({
  adapter: z.string(),
  hostSessionId: z.string(),
  workspacePath: z.string().optional(),
  role: sessionRoleSchema.optional(),
  agentIdentity: z.string(),
  hookStatePath: z.string(),
  // Host-process evidence from a hook (002 §6.3); an older client omits it.
  hostProcess: z
    .discriminatedUnion('kind', [
      z.object({
        kind: z.literal('identified'),
        pid: z.number().int().positive(),
        startTime: z.string().min(1),
        surface: z.string().min(1).optional(),
      }),
      z.object({ kind: z.literal('unknown'), reason: z.string() }),
    ])
    .optional(),
  /** Host registration time in epoch milliseconds (002 §6.1). */
  registeredAt: z.number().int().nonnegative().optional(),
});
const sessionCloseParamsSchema = z.object({
  sessionId: z.string(),
  /** Host end time in epoch milliseconds; omitted means now. */
  endedAt: z.number().int().nonnegative().optional(),
});
const eventsListParamsSchema = z.object({
  sessionId: z.string().optional(),
  monitorId: z.string().optional(),
  workspacePath: z.string().optional(),
  urgency: urgencySchema.optional(),
  tags: z.array(z.string()).optional(),
  scope: z.record(z.string(), z.string()).optional(),
  objectKey: z.string().optional(),
  unreadOnly: z.boolean().optional(),
  sinceBaseline: z.boolean().optional(),
  since: z.coerce.date<Date | string | number>().optional(),
});
const eventsAckParamsSchema = z.object({
  sessionId: z.string(),
  eventIds: z.array(z.string()).optional(),
});
const eventsRetractObjectParamsSchema = z.object({
  monitorId: z.string(),
  objectKey: z.string(),
  eventIds: z.array(z.string()),
  workspacePath: z.string().optional(),
});
// verify --use-workspace-daemon's durable scratch-cleanup tombstone (issue #414):
// install a self-expiring suppression over its synthetic object key and retract
// what that key already has, so the pending deletion is swept by the daemon
// without verify blocking a poll interval. `ttlMs` bounds the tombstone's life.
// `objectKey` is rejected at this trust boundary unless it is a synthetic verify
// scratch path (issue #418): the tombstone drives a by-KEY sweep that is only safe
// for a key no real monitored file shares, so a real watched path must never reach
// the runtime here (it would eat a later genuine event at that path).
const eventsSuppressObjectParamsSchema = z.object({
  monitorId: z.string(),
  objectKey: z.string().refine(isVerifyScratchObjectKey, {
    message:
      'objectKey must be a verify scratch path (agentmonitors-verify-<token>); the durable tombstone + by-key sweep is unsafe for a real watched path. Retract a real object by id instead.',
  }),
  ttlMs: z.number().int().positive(),
  workspacePath: z.string().optional(),
});
// verify --use-workspace-daemon's durable artifact ownership (issue #562):
// registered BEFORE the scratch file is created, so the daemon can keep that
// exact key out of later sessions even if the run is killed before any event
// projects. Only a verify scratch path carrying the run's own token is
// accepted; a real watched path never gains by-key cleanup authority.
const verifyArtifactsRegisterParamsSchema = z.object({
  runId: z.string().regex(/^[0-9a-f]{12}$/, {
    message: 'runId must be a 12-character lowercase hex verify run token',
  }),
  ownerSessionId: z.string(),
  workspacePath: z.string().min(1),
  monitorId: z.string(),
  objectKey: z.string().refine(isVerifyScratchObjectKey, {
    message:
      'objectKey must be a verify scratch path (agentmonitors-verify-<token>); a real watched path keeps its exact event-id cleanup.',
  }),
});
// The owner's explicit cleanup request after its proof: records permanent
// cleanup authority for the run's artifact and retracts its existing events.
const verifyArtifactsRequestCleanupParamsSchema = z.object({
  runId: z.string(),
});
const hookClaimParamsSchema = z.object({
  sessionId: z.string(),
  lifecycle: deliveryLifecycleSchema,
  // Cap on how many delivered high-urgency events a `turn-interruptible` claim
  // surfaces AND claims, so a length-bounded transport claims only what it
  // renders and the remainder re-delivers next context event (issue #299).
  maxEvents: z.number().int().positive().optional(),
});
const hookPreviewParamsSchema = z.object({
  sessionId: z.string(),
});
const hookDeliverySelectionParamsSchema = hookClaimParamsSchema
  .pick({ sessionId: true, lifecycle: true })
  .extend({ includeDirectPosts: z.boolean() });
const hookReserveSelectedParamsSchema =
  hookDeliverySelectionParamsSchema.extend({
    maxEvents: hookClaimParamsSchema.shape.maxEvents,
    eventIds: z.array(z.string()).optional(),
    expectedReminder: deliveryClaimReply
      .refine((claim) => claim.mode === 'delivery' && claim.events.length === 0)
      .nullable()
      .optional(),
  });
// Reserve → commit/release: the atomic surfacing protocol (006 §4, issue #300).
// `hook.reserve` shares `hook.claim`'s params (it renders the same claim but
// defers marking it claimed); `hook.commit`/`hook.release` carry the opaque
// reservation id the reserve returned.
const hookReservationParamsSchema = z.object({
  reservationId: z.string(),
});
const hookCommitParamsSchema = hookReservationParamsSchema.extend({
  presentedEventIds: z.array(z.string()).optional(),
});
const hookPreparePostsParamsSchema = hookReservationParamsSchema.extend({
  presentedEventIds: z.array(z.string()),
  truncatedEventId: z.string().optional(),
});
const hookDiagnoseParamsSchema = z.object({
  sessionId: z.string(),
  lifecycle: deliveryLifecycleSchema,
  workspacePath: z.string().min(1).optional(),
});
const historyListParamsSchema = z.object({
  monitorId: z.string().optional(),
  workspacePath: z.string().optional(),
  limit: z.number().int().positive().optional(),
});
const monitorExplainParamsSchema = z.object({
  monitorId: z.string(),
  monitorsDir: z.string(),
  // Optional: when omitted, the runtime defaults the scope to `monitorsDir` (the
  // same default `tick()` uses) so every stage of the report reads ONE
  // consistent workspace scope (issue #345 / #307). See
  // `AgentMonitorRuntime.explainMonitor`.
  workspacePath: z.string().min(1).optional(),
  historyLimit: z.number().int().positive().optional(),
  eventLimit: z.number().int().positive().optional(),
});
const verifyTimingParamsSchema = z.object({
  monitorId: z.string().min(1),
  workspacePath: z.string().min(1),
});
const verifyTimingReply = z
  .object({
    intervalMs: z.number().nonnegative().nullable(),
    pollMs: z.number().int().positive(),
  })
  .nullable();
// Operator repair of one terminal materialization retry (005 `monitor retry`).
// The route is required: a retry is only repaired through the exact
// workspace/monitor it was admitted in, never by id alone.
const retryRearmParamsSchema = z.object({
  monitorId: z.string().min(1),
  retryId: z.string().min(1),
  workspacePath: z.string().min(1),
});
const retrySkipParamsSchema = retryRearmParamsSchema.extend({
  reason: z.string().optional(),
});
const baselinesPendingParamsSchema = z.object({
  workspacePath: z.string().min(1),
});
const baselinesPendingReply = z
  .object({ pending: z.array(z.string()), failed: z.array(z.string()) })
  .nullable();
const daemonTickParamsSchema = z.object({
  monitorsDir: z.string(),
  workspacePath: z.string().optional(),
});
// Ephemeral-monitor declaration (007 §4.2 / 005 §14.4). The scope is a
// source-specific object validated by the runtime against the SAME
// `validateScope` path as `agentmonitors validate`, so it stays `unknown`-valued
// here at the IPC boundary — the source schema, not this Zod schema, is the
// authority on scope validity (AP4/BP3).
const watchDeclareParamsSchema = z.object({
  sessionId: z.string(),
  source: z.string(),
  scope: z.record(z.string(), z.unknown()),
  urgency: z.string().optional(),
  instruction: z.string().optional(),
  displayName: z.string().optional(),
});
const watchListParamsSchema = z.object({
  sessionId: z.string(),
});
const watchCancelParamsSchema = z.object({
  sessionId: z.string(),
  ephemeralId: z.string(),
});
const doctorReportParamsSchema = z.object({
  monitorsDir: z.string(),
  // Required (mirrors `DoctorReportInput.workspacePath`): a doctor report is
  // never workspace-unscoped (issue #373 — reading the live daemon's own
  // connection is the whole point of this method, so the caller must name the
  // exact scope it wants). Unlike `monitorExplainParamsSchema.workspacePath`
  // above, which is optional and defaults internally, a live-daemon doctor
  // read requires the caller to be explicit.
  workspacePath: z.string().min(1),
  historyLimit: z.number().int().positive().optional(),
});

/** Startup configuration of the loop that acquires observations. @internal */
export interface DaemonObservationLoop {
  monitorsDir: string;
  workspacePath: string;
  pollMs: number;
}

interface DispatchContext {
  runtime: AgentMonitorRuntime;
  /** Database identity captured when composing the serving runtime. */
  dbPath?: string | undefined;
  /** Data root identity captured when the serving process starts. */
  dataRoot?: string;
  startupCliPathForTest?: string | undefined;
  stop: () => void;
  reapAfterMs: number;
  lastTick: LastTickReport | undefined;
  observationLoop: DaemonObservationLoop | undefined;
  codexDeliveryStatus:
    | ((
        session: ReturnType<AgentMonitorRuntime['openSession']>,
      ) => CodexSessionDeliveryStatus)
    | undefined;
}

/** Reorder only the fields that survived validation, keeping their decoded values. */
function restoreWireKeyOrder(wire: unknown, decoded: unknown): void {
  if (
    wire === decoded ||
    wire === null ||
    decoded === null ||
    typeof wire !== 'object' ||
    typeof decoded !== 'object'
  ) {
    return;
  }

  if (Array.isArray(wire) || Array.isArray(decoded)) {
    if (Array.isArray(wire) && Array.isArray(decoded)) {
      for (const [index, item] of decoded.entries()) {
        restoreWireKeyOrder(wire[index], item);
      }
    }
    return;
  }

  // Surviving wire keys come first. Defaults with no wire key follow them.
  const keys = new Set([...Object.keys(wire), ...Object.keys(decoded)]);
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(decoded, key);
    if (!field) continue;
    restoreWireKeyOrder(
      Object.getOwnPropertyDescriptor(wire, key)?.value,
      field.value,
    );
    Reflect.deleteProperty(decoded, key);
    Object.defineProperty(decoded, key, field);
  }
}

function method<P extends z.ZodType, R>(
  params: P,
  reply: z.ZodType<R>,
  handler: (
    params: z.output<P>,
    context: DispatchContext,
  ) => NoInfer<R> | Promise<NoInfer<R>>,
  afterDecode?: (decoded: NoInfer<R>) => void,
) {
  return {
    params,
    decode(wire: unknown): R {
      const decoded = reply.parse(wire);
      // Keep array indices aligned with the wire through order restoration.
      restoreWireKeyOrder(wire, decoded);
      afterDecode?.(decoded);
      return decoded;
    },
    dispatch: (input: unknown, context: DispatchContext) =>
      handler(params.parse(input), context),
  };
}

const noParams = z.object({});
const okReply = z.looseObject({ ok: z.literal(true) });

/**
 * Version of the lifecycle and delivery contract a daemon serves. Hook clients
 * write only to a daemon that reports the same version on `ping` (002 §10.4).
 * Bump it whenever a hook's lifecycle or delivery requests change meaning.
 * @internal
 */
export const DAEMON_PROTOCOL_VERSION = 1;
const cleanupReply: z.ZodType<VerifyArtifactCleanupResult> = z.looseObject({
  artifact: verifyArtifactReply,
  retractedEventCount: z.number(),
});
const removedReply = z.looseObject({ removed: z.number() });
type ScopedPostParams = z.input<typeof postMessageInputSchema> & {
  key: string;
  workspacePath: string;
};
const scopedPostParams = z.preprocess(
  (input: ScopedPostParams) => input,
  postMessageInputSchema.transform((input) => {
    if (input.key === undefined || input.workspacePath === undefined) {
      throw new Error('A post request key and workspace are required.');
    }
    return { ...input, key: input.key, workspacePath: input.workspacePath };
  }),
);

/** Parameter validation, reply decoding and dispatch for each socket method. @internal */
export const daemonMethods = {
  // Health probes have historically accepted a bare true or an omitted result.
  ping: method(
    noParams,
    z.union([okReply, z.literal(true)]).optional(),
    () =>
      ({
        ok: true,
        protocol: DAEMON_PROTOCOL_VERSION,
        // This daemon leaves a removed hook-state directory of an ended session
        // alone (002 §8), so `verify` may delete its own.
        keepsRemovedHookState: true,
      }) as const,
  ),
  scope: method(noParams, scopeReply, (_, { dbPath, observationLoop }) => ({
    ...(observationLoop
      ? { workspacePath: observationLoop.workspacePath }
      : {}),
    ...(dbPath === undefined ? {} : { dbPath }),
  })),
  status: method(
    noParams,
    statusReply,
    (_, { runtime, reapAfterMs, observationLoop, dbPath, lastTick }) => ({
      ...runtime.status(),
      pid: process.pid,
      reapAfterMs,
      ...(dbPath ? { dbPath } : {}),
      ...(observationLoop
        ? { workspacePath: observationLoop.workspacePath }
        : {}),
      ...(lastTick ? { lastTick } : {}),
    }),
  ),
  stop: method(
    noParams,
    z.looseObject({ stopping: z.literal(true) }).optional(),
    (_, { stop }) => {
      stop();
      return { stopping: true } as const;
    },
  ),
  'session.open': method(
    openSessionParamsSchema,
    sessionReply,
    (params, { runtime }) =>
      runtime.openSession({
        adapter: params.adapter,
        hostSessionId: params.hostSessionId,
        agentIdentity: params.agentIdentity,
        hookStatePath: params.hookStatePath,
        // An empty legacy workspace leaves the lead's existing scope intact.
        ...(params.workspacePath
          ? { workspacePath: params.workspacePath }
          : {}),
        ...(params.role ? { role: params.role } : {}),
        ...(params.hostProcess
          ? {
              hostProcess:
                params.hostProcess.kind === 'identified'
                  ? {
                      kind: 'identified' as const,
                      pid: params.hostProcess.pid,
                      startTime: params.hostProcess.startTime,
                      ...(params.hostProcess.surface
                        ? { surface: params.hostProcess.surface }
                        : {}),
                    }
                  : params.hostProcess,
            }
          : {}),
        ...(params.registeredAt !== undefined
          ? { registeredAt: new Date(params.registeredAt) }
          : {}),
      }),
  ),
  'session.close': method(
    sessionCloseParamsSchema,
    sessionReply,
    ({ sessionId, endedAt }, { runtime }) =>
      runtime.closeSession(
        sessionId,
        new Date(),
        endedAt === undefined ? undefined : new Date(endedAt),
      ),
  ),
  'session.list': method(noParams, z.array(sessionReply), (_, { runtime }) =>
    runtime.listSessions(),
  ),
  'events.list': method(
    eventsListParamsSchema,
    z.array(eventReply),
    (params, { runtime }) =>
      runtime.listEvents({
        ...(params.sessionId !== undefined
          ? { sessionId: params.sessionId }
          : {}),
        ...(params.monitorId ? { monitorId: params.monitorId } : {}),
        ...(params.workspacePath !== undefined
          ? { workspacePath: params.workspacePath }
          : {}),
        ...(params.urgency ? { urgency: params.urgency } : {}),
        ...(params.tags ? { tags: params.tags } : {}),
        ...(params.scope ? { scope: params.scope } : {}),
        ...(params.objectKey ? { objectKey: params.objectKey } : {}),
        ...(params.unreadOnly ? { unreadOnly: params.unreadOnly } : {}),
        ...(params.sinceBaseline
          ? { sinceBaseline: params.sinceBaseline }
          : {}),
        ...(params.since ? { since: params.since } : {}),
      }),
  ),
  'messages.post': method(
    postMessageInputSchema,
    messagePostReply,
    (input, { runtime }) => runtime.postMessage(input),
  ),
  'messages.postScoped': method(
    scopedPostParams,
    messagePostReply,
    (input, { runtime }) => runtime.postMessage(input),
  ),
  'events.ack': method(
    eventsAckParamsSchema,
    // `acknowledged` is absent from a daemon older than this client.
    okReply.extend({ acknowledged: z.number().optional() }).optional(),
    ({ sessionId, eventIds }, { runtime }) => ({
      ok: true as const,
      acknowledged: runtime.acknowledgeSession(sessionId, eventIds),
    }),
  ),
  'events.retractObject': method(
    eventsRetractObjectParamsSchema,
    removedReply,
    (params, { runtime }) => ({
      removed: runtime.retractObjectEvents({
        monitorId: params.monitorId,
        objectKey: params.objectKey,
        eventIds: params.eventIds,
        ...(params.workspacePath !== undefined
          ? { workspacePath: params.workspacePath }
          : {}),
      }),
    }),
  ),
  'events.suppressObject': method(
    eventsSuppressObjectParamsSchema,
    removedReply,
    (params, { runtime }) => ({
      removed: runtime.suppressObjectEvents({
        monitorId: params.monitorId,
        objectKey: params.objectKey,
        ttlMs: params.ttlMs,
        ...(params.workspacePath
          ? { workspacePath: params.workspacePath }
          : {}),
      }),
    }),
  ),
  'verifyArtifacts.register': method(
    verifyArtifactsRegisterParamsSchema,
    verifyArtifactReply,
    (params, { runtime }) => runtime.registerVerifyArtifact(params),
  ),
  'verifyArtifacts.requestCleanup': method(
    verifyArtifactsRequestCleanupParamsSchema,
    cleanupReply,
    (params, { runtime }) => runtime.requestVerifyArtifactCleanup(params),
  ),
  'hook.claim': method(
    hookClaimParamsSchema,
    deliveryClaimReply.nullable(),
    (params, { runtime }) =>
      runtime.claimDelivery(
        params.sessionId,
        params.lifecycle,
        params.maxEvents,
      ),
  ),
  'hook.reserve': method(
    hookClaimParamsSchema,
    deliveryReservationReply.nullable(),
    (params, { runtime }) =>
      runtime.reserveDelivery(
        params.sessionId,
        params.lifecycle,
        params.maxEvents,
      ),
  ),
  'hook.reserveSelected': method(
    hookReserveSelectedParamsSchema,
    deliveryReservationReply.nullable(),
    (
      {
        sessionId,
        lifecycle,
        maxEvents,
        includeDirectPosts,
        eventIds,
        expectedReminder,
      },
      { runtime },
    ) =>
      runtime.reserveDelivery(sessionId, lifecycle, maxEvents, {
        includeDirectPosts,
        ...(eventIds === undefined ? {} : { eventIds }),
        ...(expectedReminder === undefined ? {} : { expectedReminder }),
      }),
  ),
  'hook.previewSelected': method(
    hookDeliverySelectionParamsSchema.extend({
      touchSessionWhenIdle: z.boolean().optional(),
    }),
    deliveryClaimReply.nullable(),
    (
      {
        sessionId,
        lifecycle,
        includeDirectPosts,
        touchSessionWhenIdle = false,
      },
      { runtime },
    ) =>
      runtime.previewDelivery(sessionId, lifecycle, includeDirectPosts, {
        touchSessionWhenIdle,
      }),
  ),
  'hook.preparePosts': method(
    hookPreparePostsParamsSchema,
    z.boolean(),
    (params, { runtime }) =>
      runtime.preparePostDelivery(
        params.reservationId,
        params.presentedEventIds,
        params.truncatedEventId,
      ),
  ),
  'hook.commit': method(
    hookCommitParamsSchema,
    deliveryClaimReply.nullable(),
    (params, { runtime }) =>
      runtime.commitDelivery(params.reservationId, params.presentedEventIds),
  ),
  'hook.release': method(
    hookReservationParamsSchema,
    okReply.optional(),
    ({ reservationId }, { runtime }) => {
      runtime.releaseDelivery(reservationId);
      return { ok: true } as const;
    },
  ),
  'hook.preview': method(
    hookPreviewParamsSchema,
    z.array(deliveryEventReply),
    ({ sessionId }, { runtime }) =>
      runtime.previewSettledHighDelivery(sessionId),
  ),
  'hook.previewReminder': method(
    hookPreviewParamsSchema,
    z.looseObject({ reminder: z.string().nullable() }),
    ({ sessionId }, { runtime }) => ({
      reminder: runtime.previewCoalescedReminder(sessionId) ?? null,
    }),
  ),
  'hook.diagnose': method(
    hookDiagnoseParamsSchema,
    hookDiagnosisReply,
    (params, { runtime }) => ({
      ...runtime.diagnoseHookDelivery(
        params.sessionId,
        params.lifecycle,
        params.workspacePath,
      ),
      ...(params.workspacePath === undefined
        ? {}
        : { workspacePath: params.workspacePath }),
    }),
  ),
  'history.list': method(
    historyListParamsSchema,
    z.array(historyReply),
    (params, { runtime }) =>
      runtime.listObservationHistory({
        ...(params.monitorId ? { monitorId: params.monitorId } : {}),
        ...(params.workspacePath
          ? { workspacePath: params.workspacePath }
          : {}),
        ...(params.limit ? { limit: params.limit } : {}),
      }),
  ),
  'monitor.explain': method(
    monitorExplainParamsSchema,
    explainReply,
    async (params, { runtime }) => ({
      ...(await runtime.explainMonitor({
        monitorId: params.monitorId,
        monitorsDir: params.monitorsDir,
        ...(params.workspacePath
          ? { workspacePath: params.workspacePath }
          : {}),
        ...(params.historyLimit ? { historyLimit: params.historyLimit } : {}),
        ...(params.eventLimit ? { eventLimit: params.eventLimit } : {}),
      })),
      ...(params.workspacePath === undefined
        ? {}
        : { workspacePath: params.workspacePath }),
    }),
  ),
  'verify.timing': method(
    verifyTimingParamsSchema,
    verifyTimingReply,
    async ({ monitorId, workspacePath }, { runtime, observationLoop }) => {
      if (observationLoop?.workspacePath !== workspacePath) return null;
      const { monitorsDir, pollMs } = observationLoop;
      const report = await runtime.explainMonitor({
        monitorId,
        monitorsDir,
        workspacePath,
        historyLimit: 1,
        eventLimit: 1,
      });
      const scheduling = report.stages.find(
        (stage) => stage.id === 'scheduling',
      );
      if (scheduling?.status !== 'ok' || !scheduling.details) return null;
      const timing = verifyTimingReply.safeParse({
        // A successful cron scheduling stage has no fixed interval.
        intervalMs: scheduling.details['nextPollMs'] ?? null,
        pollMs,
      });
      return timing.success ? timing.data : null;
    },
  ),
  // Null when this daemon does not observe the workspace (002 §2.10). Paths are
  // compared by identity, so a symlinked spelling still matches; monitor state
  // is keyed by the daemon's own spelling.
  'baselines.pending': method(
    baselinesPendingParamsSchema,
    baselinesPendingReply,
    ({ workspacePath }, { runtime, observationLoop }) =>
      observationLoop?.workspacePath !== undefined &&
      resolvePathIdentity(observationLoop.workspacePath) ===
        resolvePathIdentity(workspacePath)
        ? runtime.pendingBaselines(
            observationLoop.monitorsDir,
            observationLoop.workspacePath,
          )
        : null,
  ),
  'retry.rearm': method(
    retryRearmParamsSchema,
    retryRepairReply,
    (params, { runtime }) => runtime.rearmMaterializationRetry(params),
  ),
  'retry.skip': method(
    retrySkipParamsSchema,
    retryRepairReply,
    (params, { runtime }) =>
      runtime.skipMaterializationRetry({
        monitorId: params.monitorId,
        retryId: params.retryId,
        workspacePath: params.workspacePath,
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
      }),
  ),
  'daemon.tick': method(
    daemonTickParamsSchema,
    tickReply,
    (params, { runtime }) =>
      runtime.tick(params.monitorsDir, params.workspacePath),
  ),
  'watch.declare': method(
    watchDeclareParamsSchema,
    ephemeralMonitorReply,
    (params, { runtime }) =>
      runtime.declareEphemeralMonitor({
        sessionId: params.sessionId,
        source: params.source,
        scope: params.scope,
        ...(params.urgency ? { urgency: params.urgency } : {}),
        ...(params.instruction ? { instruction: params.instruction } : {}),
        ...(params.displayName ? { displayName: params.displayName } : {}),
      }),
  ),
  'watch.list': method(
    watchListParamsSchema,
    z.array(ephemeralMonitorReply),
    ({ sessionId }, { runtime }) => runtime.listEphemeralMonitors(sessionId),
  ),
  'watch.cancel': method(
    watchCancelParamsSchema,
    ephemeralMonitorReply,
    (params, { runtime }) =>
      runtime.cancelEphemeralMonitor(params.sessionId, params.ephemeralId),
  ),
  'doctor.report': method(
    doctorReportParamsSchema,
    doctorReply,
    async (
      params,
      {
        runtime,
        codexDeliveryStatus,
        dbPath,
        dataRoot = resolvePathIdentity(resolveDataRoot()),
        startupCliPathForTest,
        observationLoop,
        reapAfterMs,
      },
    ) => {
      const report = withEffectiveCadence(
        await runtime.doctorReport({
          monitorsDir: params.monitorsDir,
          workspacePath: params.workspacePath,
          ...(params.historyLimit ? { historyLimit: params.historyLimit } : {}),
          ...(observationLoop?.workspacePath === params.workspacePath
            ? { pollMs: observationLoop.pollMs }
            : {}),
        }),
        reapAfterMs,
      );
      const invoked = process.argv[1];
      // The built CLI always reports its own loaded entry.
      const daemonBinary =
        loadedCliPath ??
        startupCliPathForTest ??
        (invoked ? resolvePathIdentity(invoked) : undefined);
      const daemonEnvironment = {
        daemonVersion: getCliVersion(),
        daemonDataRoot: dataRoot,
        ...(daemonBinary ? { daemonBinary } : {}),
        ...(dbPath ? { daemonDbPath: dbPath } : {}),
        ...(observationLoop
          ? { daemonWorkspacePath: observationLoop.workspacePath }
          : {}),
      };
      if (!codexDeliveryStatus) return { ...report, ...daemonEnvironment };
      return {
        ...report,
        ...daemonEnvironment,
        codexDelivery: report.leadSessions
          .filter(
            (session) =>
              session.adapter === 'codex' && session.status === 'active',
          )
          .map(codexDeliveryStatus),
      };
    },
    removeEmptyMonitorWork,
  ),
};

/** @internal */
export type DaemonMethod = keyof typeof daemonMethods;
/** @internal */
export type DaemonParams<M extends DaemonMethod> = z.input<
  (typeof daemonMethods)[M]['params']
>;
/** @internal */
export type DaemonResult<M extends DaemonMethod> = ReturnType<
  (typeof daemonMethods)[M]['decode']
>;

/** @internal */
export function isDaemonMethod(value: unknown): value is DaemonMethod {
  return typeof value === 'string' && Object.hasOwn(daemonMethods, value);
}

// A mapped view keeps the selected decoder's output tied to the method key.
const methodsByResult: {
  [M in DaemonMethod]: { decode: (wire: unknown) => DaemonResult<M> };
} = daemonMethods;

/** @internal */
export function decodeDaemonReply<M extends DaemonMethod>(
  method: M,
  result: unknown,
): DaemonResult<M> {
  return methodsByResult[method].decode(result);
}
