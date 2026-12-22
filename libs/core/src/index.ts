// Shell arguments and command boundaries shared by runtime diagnostics and CLI suggestions.
export {
  _monitorCommandLine,
  shellArg,
  shellSingleQuote,
} from './commands/shell-arguments.js';

// Schema
export {
  monitorFrontmatterSchema,
  notifySchema,
  shapeSchema,
  payloadSchema,
  // Backs the `BaselineStrategy` union below (`typeof baselineStrategyValues[number]`) —
  // exported alongside it so API Extractor can resolve the type without an
  // ae-forgotten-export warning in the checked-in API report.
  baselineStrategyValues,
} from './schema/monitor-schema.js';
export {
  validateScope,
  validateWatchScope,
  changeDetectionCollectionError,
  invalidTimezoneError,
  isValidIanaTimeZone,
} from './schema/validate-scope.js';
export type {
  MonitorFrontmatter,
  NotifyConfig,
  MonitorDefinition,
  Urgency,
  NotifyStrategy,
  BaselineStrategy,
} from './schema/types.js';
export type {
  PayloadForm,
  PayloadEncoding,
  ShapeConfig,
  PayloadConfig,
} from './schema/monitor-schema.js';

// Parser
export { monitorKeyWarnings } from './schema/unknown-keys.js';
export { parseMonitor, parseMonitorFile } from './parser/parse-monitor.js';
export { readMonitorFileSync } from './parser/read-monitor-file.js';
export type {
  ParseResult,
  ParseError,
  ParseOutcome,
} from './parser/parse-monitor.js';
export {
  scanMonitors,
  scanMonitorsWithProgress,
} from './parser/scan-monitors.js';
export type {
  ScanResult,
  MonitorScanOptions,
  DuplicateMonitorId,
} from './parser/scan-monitors.js';

// Identity-verified cleanup signals (008 §5): the one gate every cleanup or
// enforcement signal passes through, shared by the CLI and source plugins so
// none of them signals a stored pid/pgid without re-verifying it.
export {
  describeSignalAbstention,
  isChildUnreaped,
  reportSignalAbstention,
  sendVerifiedSignal,
  spawnedProcessGroup,
} from './process/process-identity.js';
export type {
  ChildProcessHandle,
  GroupMembershipTracking,
  IdentityEvidence,
  RecordedProcessTarget,
  SignalAbstention,
  SignalOutcome,
  SignalTarget,
  SpawnedProcessGroupTarget,
  SpawnedProcessTarget,
  VerifiedSignalOptions,
} from './process/process-identity.js';
export {
  readProcessStartIdentity,
  readProcessTable,
} from './process/process-table.js';
// Host-process evidence for session liveness (002 §6.3, Refs #396).
export {
  detectHostProcess,
  hostProcessLiveness,
  readHostAncestryEntry,
} from './process/host-process.js';
export type {
  HostAncestryEntry,
  HostAncestryLookup,
  HostAncestryReader,
  HostArgumentsReader,
  HostProcessEvidence,
  HostProcessLiveness,
  HostProcessSignature,
} from './process/host-process.js';
export type {
  ProcessIdentityRecord,
  ProcessTableReader,
  ProcessTableReading,
} from './process/process-table.js';

// Local-data permission model (issue #292): owner-only enforcement shared by
// core persistence and the CLI's socket/lock/coordination artifacts, so the
// thin CLI (AP6) does not invent its own permission logic.
export {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  ensurePrivateDir,
  isErrnoException,
  restrictExistingPathMode,
  restrictSocketMode,
  withRestrictedUmask,
  writePrivateFileAtomic,
} from './security/local-permissions.js';
export type { WritePrivateFileAtomicOptions } from './security/local-permissions.js';

// Storage
export { createDb } from './storage/db.js';
export type { RuntimeDb } from './storage/db.js';

// Versioned source-neutral envelope admission and semantic identity.
export {
  EXTERNAL_EVENT_SCHEMA,
  externalEventLimits,
  externalEventReservedScopeKeys,
  validateExternalEventEnvelope,
} from './external-ingress/contract.js';
export {
  externalEventObjectKey,
  externalEventSemanticHash,
} from './external-ingress/identity.js';
export type {
  ExternalEventEnvelope,
  ExternalEventEnvelopeValidationResult,
  ExternalEventError,
  ExternalEventErrorCode,
  ExternalEventScope,
  ExternalJsonObject,
  ExternalJsonValue,
} from './external-ingress/contract.js';

// Observation sources
export { SourceRegistry } from './observation/registry.js';
export { generateMonitorSchema } from './observation/schema-generator.js';
export { displayObjectKey } from './observation/display.js';
export { canonicalizeJson } from './observation/json-comparison.js';
export type {
  ChangeKind,
  JsonSchema,
  Observation,
  ObservationContext,
  ObservationResult,
  ObservationSource,
} from './observation/types.js';
export {
  diffKeyedCollection,
  parseKeyedCollectionConfig,
  resolveDottedPath,
} from './observation/keyed-collection.js';
export type {
  KeyedCollectionConfig,
  KeyedCollectionResult,
  KeyedSnapshot,
} from './observation/keyed-collection.js';

// Notification
export {
  parseDuration,
  parseOperationTimeoutMs,
  DEFAULT_OPERATION_TIMEOUT_MS,
  OPERATION_TIMEOUT_PATTERN,
  MAX_OPERATION_TIMEOUT_MS,
  createImmediateNotifier,
  createDebounceNotifier,
  createThrottleNotifier,
} from './notify/notifier.js';
export type { Notifier, NotifyCallback } from './notify/types.js';

// Runtime
export {
  AgentMonitorRuntime,
  DEFAULT_SUSPENSION_RETENTION_MS,
  isVerifyScratchObjectKey,
} from './runtime/service.js';
export type {
  HostLivenessOptions,
  MonitorFileAccess,
} from './runtime/service.js';
export {
  POST_MONITOR_ID,
  postMessageInputSchema,
} from './runtime/message-policy.js';
export {
  MaterializationRetryCapacityError,
  MaterializationRetryNotFoundError,
  MaterializationRetryTransitionError,
  RuntimeStore,
} from './runtime/store.js';
export { MaterializationRetrySerializationError } from './runtime/retry-envelope.js';
// Shared cron and notify timings used by the runtime and CLI.
export { schedulingDefaults } from './runtime/scheduling-defaults.js';
export {
  resolveMonitorCadence,
  resolveMonitorCadenceForSource,
  type MonitorCadence,
} from './runtime/monitor-cadence.js';
export {
  buildDiff,
  buildTextDiff,
  fingerprintText,
  renderShapeArtifact,
} from './runtime/diff.js';
export type { ChangeDetectionStrategy } from './runtime/diff.js';
// Shape stage (G15): deterministic derived facts + render-then-diff
export {
  computeDerivedFacts,
  renderArtifact,
  validateCelPredicate,
} from './runtime/shape.js';
export type { DerivedFactRule, DerivedFact } from './runtime/shape.js';
export {
  applyPayloadTransform,
  validatePayloadTransform,
} from './runtime/transform.js';
export type {
  PayloadTransform,
  TransformLanguage,
  TransformOutcome,
} from './runtime/transform.js';
export { shapeObservation } from './runtime/shape-stage.js';
export type {
  ShapeStageConfig,
  ShapedObservation,
} from './runtime/shape-stage.js';
// Hook-deliver debug diagnosis (issue #334): why `hook deliver` surfaced
// nothing at a given lifecycle — high work is settling, a fresh normal/low
// batch is reserved by another transport, or no new work remains. Previously
// claimed work stays unread without blocking fresh batches. Read-only; never mutates.
export {
  classifyReminderHold,
  classifySettleWindowHold,
} from './runtime/hook-delivery-diagnosis.js';
export type {
  HookDeliveryDiagnosis,
  HookDeliveryHold,
  HookDeliveryHoldReason,
} from './runtime/hook-delivery-diagnosis.js';
export type {
  AgentLifecycleEvent,
  AgentSessionRole,
  AgentSessionStatus,
  AgentSessionRecord,
  HostProcessRecord,
  DeclareEphemeralMonitorInput,
  DeliveryClaim,
  DeliveryEventSummary,
  DeliveryLifecycle,
  DeliveryMode,
  DeliveryReservation,
  DoctorDeliveryCounts,
  EphemeralMonitorRecord,
  EphemeralMonitorStatus,
  ExternalEventReceiptCompletion,
  ExternalEventReceiptContext,
  ExternalEventReceiptDecision,
  ExternalEventReceiptInput,
  ExternalEventReceiptOperation,
  ExternalEventReceiptOutcome,
  ExternalEventReceiptRecord,
  ExternalObjectSequenceRecord,
  EphemeralMonitorWork,
  RegisterVerifyArtifactInput,
  VerifyArtifactCleanupCause,
  VerifyArtifactCleanupResult,
  VerifyArtifactRecord,
  DoctorMonitorKind,
  DoctorMonitorRollup,
  HeldNotifyBarrier,
  HeldNotifyWork,
  HeldNotifyDisposition,
  DoctorParseError,
  DoctorReportInput,
  ErroredObservation,
  EventQuery,
  InterpretDecision,
  MonitorDeliveryProjection,
  MonitorDeliveryState,
  MaterializationRetryQuery,
  MaterializationRetryDiagnostic,
  MaterializationRetryRepairInput,
  MaterializationRetryRepairOutcome,
  MaterializationRetryRepairResult,
  MaterializationRetrySkipInput,
  OrphanedMonitorWork,
  MaterializationRetryRecord,
  MaterializationRetryStatus,
  MaterializationRetrySummary,
  EnqueueMaterializationRetryInput,
  MonitorDoctorReport,
  MonitorEventRecord,
  MessageState,
  PostMessageInput,
  MonitorExplainInput,
  MonitorExplainReport,
  MonitorExplainStage,
  MonitorExplainStageId,
  MonitorExplainStageStatus,
  MonitorRuntimeState,
  NotifyRuntimeState,
  ObservationHistoryQuery,
  ObservationHistoryRecord,
  ObservationOutcome,
  OpenSessionInput,
  TransportBinding,
  PendingDebounceState,
  PendingRollupState,
  RuntimeStatus,
  RuntimeTickOptions,
  RuntimeTickResult,
  SessionEventFilter,
  SessionObjectCursorRecord,
  SessionUnreadCounts,
  SessionHookState,
  SkippedMonitor,
  StoredObservationEnvelope,
  UnretainedObservationLoss,
  WatchHandle,
  UrgencyCounts,
} from './runtime/types.js';
export {
  defaultNotifyConfigForUrgency,
  MATERIALIZATION_RETRY_DELAYS_MS,
  MATERIALIZATION_RETRY_MAX_ATTEMPTS,
  MATERIALIZATION_RETRY_MAX_BYTES,
  MATERIALIZATION_RETRY_MAX_RECORDS,
  MATERIALIZATION_RETRY_SKIP_REASON_MAX_LENGTH,
} from './runtime/types.js';

// Adapters
export { claudeCodeAdapter } from './adapter/claude.js';
export {
  claudeCodeSurface,
  detectClaudeCodeHostProcess,
} from './adapter/claude-host-process.js';
export type { ClaudeCodeSurface } from './adapter/claude-host-process.js';
export {
  CHANNEL_DELIVERY_ID_META_KEY,
  isChannelDeliveryId,
  isClaudeTranscriptPathForSession,
  scanClaudeTranscriptForChannelPush,
} from './adapter/claude-transcript.js';
export type {
  ChannelPushConfirmationQuery,
  ChannelPushScanResult,
} from './adapter/claude-transcript.js';
export { codexAdapter } from './adapter/codex.js';
export type { AgentRuntimeAdapter } from './adapter/types.js';
export { createClaudeInterpretAdapter } from './adapter/interpret.js';
export type {
  InterpretAdapter,
  InterpretInput,
  InterpretResult,
  ClaudeInterpretAdapterOptions,
} from './adapter/interpret.js';

export type { CommandLifeToken } from './process/command-life-token.js';
export { CommandProcessJournal } from './process/command-process-journal.js';
export type {
  CommandProcessOwner,
  RestartSweepOutcome,
  RestartSweepResult,
} from './process/command-process-journal.js';
