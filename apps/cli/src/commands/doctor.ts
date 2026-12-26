import { lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkCodexHooks } from '../codex-hook-check.js';
import { Command, Option } from 'commander';
import type {
  AgentSessionRecord,
  DoctorMonitorRollup,
  HookDeliveryDiagnosis,
  MaterializationRetrySummary,
  MonitorDoctorReport,
  OrphanedMonitorWork,
  UnretainedObservationLoss,
} from '@agentmonitors/core';
import { shellArg } from '@agentmonitors/core';
import {
  describeUnretainedObservation,
  retryRecordLines,
} from '../retry-diagnostics.js';
import { readLocalState } from '../local-state.js';
import { checkChannelWorkspaces } from '../channel-workspace-check.js';
import { resolveHookSocket } from '../hook-socket.js';
import {
  DaemonConnectionError,
  DaemonUnsupportedRequestError,
  resolveSocketPath,
} from '../daemon-ipc.js';
import { resolveManualDaemonSocketPath } from '../manual-daemon.js';
import {
  diagnoseHookDeliveryClient,
  doctorReportClient,
  doctorReportInProcess,
  listWatchClient,
  listWatchInProcess,
  UnconfirmedWorkspaceScopeError,
  type CliDoctorReport,
} from '../runtime-client.js';
import { resolveWorkspaceDbPath } from '../workspace-db-path.js';
import {
  explainCommand,
  historyCommand,
  _monitorCommandLine,
  shellSingleQuote,
  workspaceFlags,
  workspaceMonitorsDir,
} from '../suggested-commands.js';
import {
  resolveDataRoot,
  resolveDataRootInfo,
  resolvePathIdentity,
  workspacePaths,
} from '../workspace-paths.js';
import {
  collectEnvironment,
  environmentSystem,
  failsWorkspaceChecks,
  renderEnvironment,
  type EnvironmentReport,
} from '../doctor-environment.js';
import { registryFailureAdvice } from '../registry-remediation.js';
import { getCliVersion, loadedCliPath } from '../cli-version.js';
import {
  readTransportHeartbeatsResult,
  transportRegistryDir,
  type TransportName,
} from '../transport-heartbeat.js';
import {
  computeTransportHealth,
  failsTransportCheck,
  isAdvisoryProblem,
  isSharedProblem,
  type DeliveryTransportHealth,
  type TransportStatus,
  channelRouteLabel,
} from '../transport-health.js';
import {
  checkMonitors,
  findWatchTargetWarnings,
  PLACEHOLDER_PATHS_WARNING,
  ZERO_MATCH_GLOB_WARNING,
} from '../monitor-check.js';
import { findWorkspaceRoot } from '../workspace-resolution.js';
import {
  describeServedWorkspace,
  servesWorkspace,
} from '../served-workspace.js';
import { commandPollArgvWarning } from './command-argv-warning.js';

/**
 * A single named health check with an actionable remediation on failure.
 *
 * `idle` (issue #373) is distinct from `fail`: it names a check that legitimately
 * does not apply right now (no agent session currently open for this workspace)
 * rather than a genuine problem. Only `fail` drives a non-zero exit code — an
 * idle-only report exits 0, same as an all-`pass` one.
 */
type DoctorCheckStatus = 'pass' | 'fail' | 'warn' | 'skip' | 'idle';

interface DoctorCheck {
  name: string;
  status: DoctorCheckStatus;
  detail: string;
  /** Present only on `fail`; the concrete next step the author should take. */
  remediation?: string;
}

// Remediation strings. Each names a concrete command or edit — never a bare
// "something is wrong". The project-enabled step names the same enable
// action as the `session start` monitors-found-but-disabled advisory (issue
// #269) — creating `.claude/agentmonitors.local.md` with `enabled: true` —
// but leads with the one-shot bootstrap command (issue #310) that now does
// that for you.
//
// `daemon-reachable` and `lead-session`'s `detail` strings (below, in
// buildChecks) each carry an extra context clause (issue #331): both checks
// legitimately fail whenever no agent session is currently open (e.g. right
// after the setup-monitors skill's manual-test recipe tears down its
// throwaway daemon/session) — that is expected, not evidence of a broken
// setup, so the fail line says so instead of just looking alarming.
const ENABLE_REMEDIATION =
  'Run `agentmonitors init --enable-only`, or create `.claude/agentmonitors.local.md` in this project with `enabled: true` yourself.';
const DAEMON_REMEDIATION =
  'Start it with `agentmonitors daemon run`, or it starts automatically when a Claude Code session opens.';

/** Plain `daemon stop` refuses a daemon that serves another workspace (005 §9.4). */
function otherWorkspaceRemediation(
  enabled: boolean,
  socketPath: string,
): string {
  const own = enabled
    ? 'This workspace is enabled, so check whether --socket, AGENTMONITORS_SOCKET or its `socket:` setting names that daemon by mistake.'
    : 'Run `agentmonitors init --enable-only` here so this workspace gets its own daemon.';
  return `That daemon does not watch this workspace. ${own} Or stop that one with \`agentmonitors daemon stop --socket ${shellArg(socketPath)}\` and start one here.`;
}

// The lead-session remediation points at `session start` — the flagless
// lazy-boot path that matches real usage (the SessionStart hook runs exactly
// this command): it boots the project daemon if needed and registers a lead
// session in one shot. It deliberately does NOT recommend `session open`, whose
// `--host-session-id` is a required option with no meaningful value for a
// manual, no-plugin CLI user (issue #387) — copy-pasting a `session open`
// invocation hits `error: required option '--host-session-id' not specified`,
// a reproducible dead end reached by following doctor's own advice. For the
// manual case we print the exact stdin payload `session start` reads
// (`session_id` + `cwd`, delivered as JSON on stdin like a real hook), using an
// explicit `manual-cli-session` placeholder so the printed command runs verbatim.
//
// It also names the exact workspace path doctor searched (issue #335) so a
// future db/socket-derivation mismatch between doctor and `session start`/
// `session list` is self-diagnosing: compare this value against
// `agentmonitors session list`'s workspace column directly, rather than
// guessing whether the two commands agree.
//
// The printed command wraps the JSON payload in shell single-quotes for
// `echo`. `JSON.stringify` never emits an unescaped `'`, but the workspace
// path it embeds can legitimately contain one (e.g. a macOS "Mike's Mac"
// home directory) — so the payload itself can. `shellSingleQuote` closes the
// quote, escapes the embedded `'`, and reopens it (the standard POSIX idiom)
// so the printed command stays runnable verbatim regardless of the path.

// Until the project is enabled `session start` registers nothing and boots no
// daemon, so no hint may promise either one (issue #906).
const ENABLE_FIRST =
  'Enable monitoring first (`agentmonitors init --enable-only`; see project-enabled).';

function daemonRemediation(enabled: boolean): string {
  return enabled
    ? DAEMON_REMEDIATION
    : `${ENABLE_FIRST} Then start the daemon with \`agentmonitors daemon run\`.`;
}

function leadSessionRemediation(
  workspacePath: string,
  enabled: boolean,
): string {
  if (!enabled) {
    return `${ENABLE_FIRST} Until then \`agentmonitors session start\` reports monitoring disabled and registers no session. Doctor searched for a lead session registered to workspace "${workspacePath}".`;
  }
  // Build the manual stdin payload with JSON.stringify so the embedded path is
  // correctly quoted as JSON; shellSingleQuote then makes the whole payload
  // safe to embed in the single-quoted shell string below.
  const manualPayload = JSON.stringify({
    session_id: 'manual-cli-session',
    cwd: workspacePath,
  });
  return `Open a Claude Code session in this workspace — the SessionStart hook runs \`agentmonitors session start\`, which lazy-boots the daemon and registers a lead session automatically. To register one by hand (no plugin), pipe a hook payload to that same command: \`echo ${shellSingleQuote(manualPayload)} | agentmonitors session start\`. Doctor searched for a lead session registered to workspace "${workspacePath}" — compare against \`agentmonitors session list\`.`;
}
const NEVER_OBSERVED_REMEDIATION =
  'The daemon has not observed this monitor yet. Start it with `agentmonitors daemon run` (or wait for the next tick), then check `agentmonitors monitor history <id>`; `agentmonitors monitor test <path>` dry-runs it now.';

/**
 * With no daemon to observe it and no agent session waiting on one, a monitor
 * without history is pending, not broken. A running daemon that has not
 * observed it, or an open session with no daemon, stays a failure.
 */
function pendingObservationRemediation(
  monitorId: string,
  enabled: boolean,
): string {
  if (!enabled) {
    return `${ENABLE_FIRST} Then start the daemon with \`agentmonitors daemon run\` and check \`agentmonitors monitor history ${monitorId}\`; \`agentmonitors monitor test <path>\` dry-runs it now.`;
  }
  return `Nothing is wrong yet. Start the daemon with \`agentmonitors daemon run\` (or open a Claude Code session), then check \`agentmonitors monitor history ${monitorId}\`; \`agentmonitors monitor test <path>\` dry-runs it now.`;
}

/**
 * Older daemon reports omit retry metadata entirely (no per-monitor summaries
 * and no orphan groups); for those the empty-summary default is preserved.
 * On a current report, a monitor row without `materializationRetries` whose id
 * has retained work in an orphan group is deliberately unattributed (a
 * duplicated id reports its outbox there), so no count is claimed; otherwise
 * it has no retained work.
 */
function retryOutboxFor(
  report: Pick<MonitorDoctorReport, 'orphanedMonitorWork'>,
  monitor: DoctorMonitorRollup,
): MaterializationRetrySummary | undefined {
  if (monitor.materializationRetries) return monitor.materializationRetries;
  // Only an id whose outbox really sits in an orphan group is "orphaned"; a
  // duplicated id whose group holds only a loss has an empty outbox, so 0/0 is true.
  if (orphanedWorkFor(report, monitor.id)?.materializationRetries) {
    return undefined;
  }
  return { pending: 0, terminal: 0, bytes: 0, records: [] };
}

/** The orphan group holding this id's obligations, if any. */
function orphanedWorkFor(
  report: Pick<MonitorDoctorReport, 'orphanedMonitorWork'>,
  monitorId: string,
): OrphanedMonitorWork | undefined {
  return report.orphanedMonitorWork?.find(
    (group) => group.monitorId === monitorId,
  );
}

/**
 * `monitor retry rearm|skip <id> <retryId>` for the oldest terminal retry of
 * an outbox, the one that keeps its monitor paused, carrying `--workspace`
 * like `historyCommand` (the repairs have no `--dir`). `undefined` when
 * the outbox holds no terminal record.
 */
function retryRepairCommands(
  report: MonitorDoctorReport,
  id: string,
  summary: MaterializationRetrySummary | undefined,
): { rearm: string; skip: string } | undefined {
  const oldest = summary?.records.find(({ status }) => status === 'terminal');
  if (!oldest) return undefined;
  const flags = workspaceFlags(report.workspacePath);
  const ids = [id, oldest.id];
  return {
    rearm: _monitorCommandLine(['retry', 'rearm'], flags, ids),
    skip: _monitorCommandLine(['retry', 'skip'], flags, ids),
  };
}

/** The two repairs for a stopped monitor, in one sentence. */
function retryRepairSentence(repairs: { rearm: string; skip: string }): string {
  return `Once the cause is fixed, retry it with \`${repairs.rearm}\`, or give it up as a recorded loss with \`${repairs.skip}\`.`;
}

const STATUS_GLYPH: Record<DoctorCheckStatus, string> = {
  pass: '✓',
  fail: '✗',
  skip: '○',
  // Something looks wrong but may be intended: no pass, and no non-zero exit.
  warn: '!',
  // Distinct from both `fail` (✗) and `skip` (○): the check ran and found the
  // expected-when-idle state described in its `detail`, not a genuine problem
  // (issue #373).
  idle: '◇',
};

/** Printed once, beside the verdict. `!` marks warnings and delivery problems. */
const LEGEND =
  'Legend: ✓ passed  ✗ failed  ◇ idle or pending (not a failure)  ○ skipped  ! warning or delivery problem';

/**
 * Monitors the verdict names because they may never fire: globs or paths that
 * match no files, a command that looks like shell syntax, or a latest run that errored or
 * in which the source (such as a failing command) reported a problem.
 */
function monitorsThatMayNeverFire(
  report: MonitorDoctorReport,
  staticWarnings: ReadonlyMap<string, readonly StaticWarning[]>,
): string[] {
  return report.monitors
    .filter((monitor) => monitor.valid)
    .flatMap((monitor) => {
      const reasons = [
        ...(staticWarnings.get(monitor.id) ?? []).map(({ reason }) => reason),
        ...(monitor.sourceHealth
          ? [monitor.sourceHealth.message]
          : monitor.observationError !== undefined
            ? ['latest observation errored']
            : []),
      ];
      return reasons.length > 0
        ? [`${monitor.id} (${reasons.join(', ')})`]
        : [];
    });
}

/** The one-line answer to "is anything wrong?", agreeing with the exit code. */
function verdictLine(
  checks: readonly DoctorCheck[],
  daemonRunning: boolean,
  servesOther: boolean,
  hasLeadSession: boolean,
  health: DeliveryTransportHealth,
  mayNeverFire: readonly string[],
): string {
  const quiet =
    mayNeverFire.length > 0
      ? ` These monitors may never fire: ${mayNeverFire.join('; ')}.`
      : '';
  const failed = checks.filter((check) => check.status === 'fail');
  if (failed.length > 0) {
    return `Verdict: ✗ Problems found: ${String(failed.length)} check(s) failed (${failed.map((check) => check.name).join(', ')}).${quiet} Follow the ↳ steps above.`;
  }
  const state = !daemonRunning
    ? 'No problems found, but nothing is being monitored yet: no daemon is running.'
    : servesOther
      ? 'No problems found, but nothing is being monitored here: the running daemon serves another workspace.'
      : !hasLeadSession
        ? 'No problems found, but nothing is being delivered: no agent session is open.'
        : !health.deliverable
          ? 'No problems found, but delivery is not active yet (see delivery-verdict).'
          : 'Healthy: no checks failed.';
  const warned = checks.some((check) => check.status === 'warn');
  return `Verdict: ✓ ${state}${quiet}${warned ? ' Review the warnings above.' : ''}`;
}

/**
 * Normalize counts for display. Without a separate suppressed count, any
 * legacy bucket can include suppressed rows, including expired or acknowledged
 * claims. Null marks an unavailable tally in JSON without implying zero.
 */
function deliveryCountsForOutput({ delivery }: DoctorMonitorRollup) {
  return delivery.netSuppressed === undefined
    ? { unread: null, claimed: null, acknowledged: null, netSuppressed: null }
    : delivery;
}

/**
 * One-line rollup for a monitor (criterion 2): id/source/urgency plus
 * last-observed, next-due, cadence, last-event, and per-lead-session delivery
 * counts — or the explicit "no lead session" marker when the workspace has none.
 */
/**
 * The verdict comes from the last run's persisted state, which may predate an
 * edit to the definition, so say when that was and how to check the current one.
 */
function sourceHealthRemediation(
  report: MonitorDoctorReport,
  monitor: DoctorMonitorRollup,
): string {
  const test =
    monitor.filePath === undefined
      ? '`agentmonitors monitor test` on this monitor'
      : `\`${['agentmonitors', 'monitor', 'test', monitor.filePath].map(shellArg).join(' ')}\``;
  const observed = monitor.lastObservedAt
    ? ` at ${monitor.lastObservedAt.toISOString()}`
    : '';
  return `This reflects the last run${observed}, which may predate your latest edit. Run ${test} to check the current definition and see the output, or inspect \`${historyCommand(report, monitor.id)}\`.`;
}

function rollupLine(
  report: MonitorDoctorReport,
  monitor: DoctorMonitorRollup,
  hasLeadSession: boolean,
): string {
  const retryOutbox = retryOutboxFor(report, monitor);
  const delivery = deliveryCountsForOutput(monitor);
  // A duplicated id's drop is reported once, in its orphan group's check.
  const orphanedLoss = orphanedWorkFor(report, monitor.id)
    ?.unretainedObservationLoss
    ? ['dropped-observation=orphaned']
    : [];
  return [
    `source=${monitor.sourceName}`,
    `urgency=${monitor.urgency}`,
    `cadence=${monitor.cadence}`,
    `last-observed=${monitor.lastObservedAt ? monitor.lastObservedAt.toISOString() : 'never'}`,
    `next-due=${monitor.nextDueAt ? monitor.nextDueAt.toISOString() : 'unknown'}`,
    `last-event=${monitor.lastEventAt ? monitor.lastEventAt.toISOString() : 'none'}`,
    retryOutbox
      ? `retry-outbox=${String(retryOutbox.pending)}/${String(retryOutbox.terminal)}`
      : 'retry-outbox=orphaned',
    ...orphanedLoss,
    hasLeadSession
      ? delivery.netSuppressed === null
        ? 'delivery-counts=unavailable (older daemon)'
        : `unread/claimed/acked/net-suppressed=${String(delivery.unread)}/${String(delivery.claimed)}/${String(delivery.acknowledged)}/${String(delivery.netSuppressed)}`
      : 'lead-session=none',
  ].join('  ');
}

/** A problem visible in the definition itself, before any run. */
interface StaticWarning {
  /** Short form, for the verdict line. */
  reason: string;
  /** Full form, for the monitor's check line. */
  text: string;
}

async function collectStaticWarnings(
  monitors: Awaited<ReturnType<typeof checkMonitors>>['monitors'],
  workspace: string,
): Promise<Map<string, StaticWarning[]>> {
  const warnings = new Map<string, StaticWarning[]>();
  const add = (id: string, warning: StaticWarning): void => {
    warnings.set(id, [...(warnings.get(id) ?? []), warning]);
  };
  for (const [id, text] of await findWatchTargetWarnings(monitors, workspace)) {
    add(id, {
      reason:
        text === ZERO_MATCH_GLOB_WARNING
          ? 'globs match no files'
          : text === PLACEHOLDER_PATHS_WARNING
            ? 'paths are still the scaffold placeholder'
            : 'paths match no tracked file',
      text,
    });
  }
  for (const { monitor } of monitors) {
    if (monitor.frontmatter.watch.type !== 'command-poll') continue;
    const text = commandPollArgvWarning(monitor.frontmatter.watch['command']);
    if (text) {
      add(monitor.id, { reason: 'command looks like shell syntax', text });
    }
  }
  return warnings;
}

/**
 * Build the ordered check sequence (criterion 1). The report supplies every
 * durable-state fact; `enabled` and `daemonRunning` are CLI-only inputs. Each
 * check drives the exit code: any `fail` makes doctor exit non-zero.
 *
 * `activeLeadSessions` is the workspace's lead sessions filtered to
 * `status === 'active'` (issue #425 review, round 5) — `report.leadSessions`
 * includes sessions a prior `session close` already marked `dormant`, and a
 * dormant session is not a live recipient. Every check below that gates on
 * "is an agent session currently open" must agree on that same active set, or
 * a closed session reads as `pass`/`fail` on one check and `idle` on the
 * sibling check that already accounts for it (`daemon-reachable` previously
 * did; `lead-session`, the per-monitor rollup, and the JSON `leadSession`
 * field did not, which is what let a closed session's dormant record cross
 * the CLI boundary as if it were still live).
 */
function buildChecks(
  report: MonitorDoctorReport,
  activeLeadSessions: readonly AgentSessionRecord[],
  enabled: boolean,
  daemonRunning: boolean,
  socketPath: string,
  staticWarnings: ReadonlyMap<string, readonly StaticWarning[]>,
  daemonErrorMessage?: string,
  servedWorkspace?: string,
): DoctorCheck[] {
  const hasActiveLeadSession = activeLeadSessions.length > 0;
  const checks: DoctorCheck[] = [];

  // 1. project enabled
  checks.push(
    enabled
      ? {
          name: 'project-enabled',
          status: 'pass',
          detail: 'Monitoring is enabled for this workspace.',
        }
      : {
          name: 'project-enabled',
          status: 'fail',
          detail: 'Monitoring is not enabled for this workspace.',
          remediation: ENABLE_REMEDIATION,
        },
  );

  // 2. monitors directory found
  checks.push(
    report.monitorsDirExists
      ? {
          name: 'monitors-directory',
          status: 'pass',
          // Files that fail to parse have no rollup, but were still found.
          detail: `Found ${String(report.monitors.length + report.parseErrors.length)} monitor(s) in ${report.monitorsDir}.`,
        }
      : {
          name: 'monitors-directory',
          status: 'fail',
          detail: `Monitors directory not found: ${report.monitorsDir}.`,
          remediation: `Create the monitors directory and scaffold a monitor with \`agentmonitors init <name> --dir ${report.monitorsDir}\`.`,
        },
  );

  // 3. every monitor validates. Parse failures can leave zero parsed rows,
  // but still require a failure check instead of "no monitors to validate".
  if (
    (!report.monitorsDirExists || report.monitors.length === 0) &&
    report.parseErrors.length === 0 &&
    report.duplicateIds.length === 0
  ) {
    checks.push({
      name: 'monitors-valid',
      status: 'skip',
      detail: 'No monitors to validate.',
    });
  } else {
    const invalidIds = report.monitors
      .filter((monitor) => !monitor.valid)
      .map((monitor) => monitor.id);
    const parseIds = report.parseErrors.map((error) => error.id);
    const dupeIds = report.duplicateIds.map((dupe) => dupe.id);
    // One monitor can fail several ways at once (invalid scope + duplicate id,
    // parse error + duplicate); count and list each failing id exactly once.
    const problemIds = [...new Set([...invalidIds, ...parseIds, ...dupeIds])];
    const problemDetails = [
      ...report.monitors
        .filter((monitor) => !monitor.valid)
        .map(
          (monitor) =>
            `${monitor.id}: ${monitor.validationError ?? 'invalid definition'}`,
        ),
      ...report.parseErrors.map((error) => `${error.id}: ${error.error}`),
      ...report.duplicateIds.map(
        (duplicate) => `${duplicate.id}: duplicate monitor id`,
      ),
    ];
    const warnings = report.monitors.flatMap((monitor) =>
      (monitor.warnings ?? []).map((warning) => `${monitor.id}: ${warning}`),
    );
    const warningDetail =
      warnings.length > 0 ? ` Warnings: ${warnings.join('; ')}` : '';
    checks.push(
      problemIds.length === 0
        ? {
            name: 'monitors-valid',
            status: 'pass',
            detail: `All ${String(report.monitors.length)} monitor(s) validate.${warningDetail}`,
          }
        : {
            name: 'monitors-valid',
            status: 'fail',
            detail: `${String(problemIds.length)} monitor(s) failed validation: ${problemIds.join(', ')}. ${problemDetails.join('; ')}${warningDetail}`,
            remediation: `Run \`agentmonitors validate ${report.monitorsDir}\` and fix the reported errors.`,
          },
    );
  }

  if (report.notifyStateErrors?.length) {
    checks.push({
      name: 'notify-state',
      status: 'fail',
      detail: report.notifyStateErrors.map(({ error }) => error).join(' '),
    });
  }
  if (report.eventTagErrors?.length) {
    checks.push({
      name: 'event-tags',
      status: 'fail',
      detail: report.eventTagErrors.map(({ error }) => error).join(' '),
    });
  }

  // 4. daemon reachable (with socket path). A down daemon is `idle`, not
  // `fail` (issue #373): the doc comment on DAEMON_REMEDIATION's detail text
  // already calls this "expected when no agent session is currently open" —
  // that framing means it must not force a non-zero exit on its own.
  //
  // But that framing is only true when no agent session is actually open
  // (issue #382): a *registered* lead session for this workspace means an
  // agent session IS (or very recently was) open, so an unreachable daemon
  // then is not "expected" — it means the daemon most likely crashed or was
  // killed out from under a live session. That must be a genuine `fail` (and
  // drive a non-zero exit), not the idle wording, which would be actively
  // misleading here.
  // Keep the connection error so the report can distinguish a timeout from
  // an absent socket.
  const daemonErrorClause = daemonErrorMessage
    ? ` (${daemonErrorMessage})`
    : '';
  // A daemon observing another workspace does not serve this one.
  const servesOther =
    servesWorkspace(servedWorkspace, report.workspacePath) === false;
  const served =
    servedWorkspace === undefined
      ? ''
      : ` ${describeServedWorkspace(servedWorkspace, report.workspacePath)}.`;
  checks.push(
    daemonRunning
      ? {
          name: 'daemon-reachable',
          status: !servesOther
            ? 'pass'
            : hasActiveLeadSession
              ? 'fail'
              : 'idle',
          detail: `Daemon is running (socket: ${socketPath}).${served}`,
          ...(servesOther
            ? { remediation: otherWorkspaceRemediation(enabled, socketPath) }
            : {}),
        }
      : hasActiveLeadSession
        ? {
            name: 'daemon-reachable',
            status: 'fail',
            detail: `No daemon reachable at ${socketPath}${daemonErrorClause}, but a lead session is registered for workspace "${report.workspacePath}" — an agent session is open with no daemon serving it (it may have crashed or been killed).`,
            remediation: daemonRemediation(enabled),
          }
        : {
            name: 'daemon-reachable',
            status: 'idle',
            detail: `No daemon reachable at ${socketPath}${daemonErrorClause} — showing persisted state from the last tick (expected when no agent session is currently open${enabled ? '; the daemon starts automatically once one is' : ''}).`,
            remediation: daemonRemediation(enabled),
          },
  );

  // 5. lead session present for this workspace. Same `idle` treatment as
  // `daemon-reachable` above and for the same reason (issue #373).
  checks.push(
    hasActiveLeadSession
      ? {
          name: 'lead-session',
          status: 'pass',
          detail: `${String(activeLeadSessions.length)} active lead session(s) registered for this workspace.`,
        }
      : {
          name: 'lead-session',
          status: 'idle',
          detail: `No lead session is currently open for workspace "${report.workspacePath}" (expected when no agent session is currently open).`,
          remediation: leadSessionRemediation(report.workspacePath, enabled),
        },
  );

  // 5b. suspended lead sessions (002 §6.3): the host process is gone, the
  // watches are paused, not lost. Informational, so `idle`, never `fail`.
  const suspendedLeads = report.leadSessions.filter(
    (session) => session.status === 'suspended',
  );
  if (suspendedLeads.length > 0) {
    checks.push({
      name: 'suspended-sessions',
      status: 'idle',
      detail: `${String(suspendedLeads.length)} lead session(s) suspended because their host process is gone: ${suspendedLeads
        .map(
          (session) =>
            `${session.id} (expires ${session.suspensionExpiresAt?.toISOString() ?? 'unknown'})`,
        )
        .join(
          ', ',
        )}. Their watches are paused, not lost; resuming the same host session re-arms them, and a suspension that is not resumed is retired at its expiry.`,
    });
  }

  // 5c. activity after suspension means the recorded process was probably the
  // wrong one. Activity never ends a suspension, so name what does.
  const activeWhileSuspended = suspendedLeads.filter(
    (session) =>
      session.suspendedAt !== undefined &&
      session.lastActiveAt > session.suspendedAt,
  );
  if (activeWhileSuspended.length > 0) {
    checks.push({
      name: 'suspended-session-activity',
      status: 'warn',
      detail: `Warning: ${activeWhileSuspended
        .map(
          (session) =>
            `session ${session.id} (host session ${session.hostSessionId}) showed activity at ${session.lastActiveAt.toISOString()}, after it was suspended`,
        )
        .join(
          '; ',
        )}. It may still be running, with the wrong host process recorded. Its watches stay paused and are retired at expiry. To re-arm them, resume that host session (for Claude Code, \`claude --resume <host session id>\`) so its SessionStart hook registers it again.`,
    });
  }

  // 6. per-monitor health (criterion 2 rollup embedded in each check line)
  for (const monitor of report.monitors) {
    const name = `monitor:${monitor.id}`;
    const rollup = rollupLine(report, monitor, hasActiveLeadSession);
    const retryOutbox = retryOutboxFor(report, monitor);
    // Advisory: the files may not exist yet, or the command may be intended,
    // so these withhold the pass without failing the run (005 §15).
    const warning = (staticWarnings.get(monitor.id) ?? [])
      .map(({ text }) => `Warning: ${text} `)
      .join('');
    if (!monitor.valid) {
      checks.push({
        name,
        status: 'skip',
        detail: `invalid definition (see monitors-valid)  ${rollup}`,
      });
    } else if (monitor.unretainedObservationLoss) {
      // A drop has no retry record, so the retry counts in the rollup cannot
      // show it; it outranks them because it cannot be recovered (002 §2).
      const loss = monitor.unretainedObservationLoss;
      checks.push({
        name,
        status: 'fail',
        detail: `${warning}${unretainedLossDetail(loss)}  ${rollup}`,
        remediation: `Inspect it with \`${explainCommand(report, monitor.id)}\` and \`${historyCommand(report, monitor.id)}\`, then repair the reported failure. ${UNRETAINED_CLEARS}`,
      });
    } else if ((retryOutbox?.terminal ?? 0) > 0) {
      checks.push({
        name,
        status: 'fail',
        detail: `${warning}terminal materialization retry  ${rollup}`,
        remediation: terminalRemediation(report, monitor.id, retryOutbox),
      });
    } else if ((retryOutbox?.pending ?? 0) > 0) {
      checks.push({
        name,
        status: 'fail',
        detail: `${warning}materialization retry pending  ${rollup}`,
        remediation: `Inspect this monitor with \`${explainCommand(report, monitor.id)}\` and investigate the retained work before advancing source state. This command diagnoses retained work; it does not retry it.`,
      });
    } else if (monitor.observationError !== undefined) {
      checks.push({
        name,
        status: 'fail',
        detail: `${warning}latest observation errored: ${monitor.observationError}  ${rollup}`,
        remediation: sourceHealthRemediation(report, monitor),
      });
    } else if (monitor.sourceHealth) {
      // Ahead of the pending state: a run that reported a problem is a finding
      // even when it left no observation history.
      checks.push({
        name,
        status: monitor.sourceHealth.severity === 'failure' ? 'fail' : 'warn',
        detail: `${warning}${monitor.sourceHealth.message}  ${rollup}`,
        remediation: sourceHealthRemediation(report, monitor),
      });
    } else if (
      monitor.neverObserved &&
      (!daemonRunning || servesOther) &&
      !hasActiveLeadSession
    ) {
      checks.push({
        name,
        status: warning ? 'warn' : 'idle',
        detail: `${warning}pending first observation (${servesOther ? 'the running daemon serves another workspace' : 'no daemon is running'})  ${rollup}`,
        remediation: pendingObservationRemediation(monitor.id, enabled),
      });
    } else if (monitor.neverObserved) {
      checks.push({
        name,
        status: 'fail',
        detail: `${warning}never observed  ${rollup}`,
        remediation: NEVER_OBSERVED_REMEDIATION,
      });
    } else if (warning) {
      checks.push({ name, status: 'warn', detail: `${warning} ${rollup}` });
    } else {
      checks.push({ name, status: 'pass', detail: rollup });
    }
  }

  for (const monitor of report.monitors) {
    if (!monitor.valid && monitor.materializationRetries) {
      addRetainedWorkCheck(
        checks,
        report,
        monitor.id,
        monitor.materializationRetries,
        { kind: 'definition' },
      );
    }
    if (!monitor.valid && monitor.unretainedObservationLoss) {
      addUnretainedLossCheck(
        checks,
        report,
        monitor.id,
        monitor.unretainedObservationLoss,
        { kind: 'definition' },
      );
    }
  }
  for (const work of report.ephemeralMonitorWork ?? []) {
    const owner: WorkOwner = {
      kind: 'live-ephemeral',
      sessionId: work.sessionId,
      ...(work.validationError !== undefined
        ? { validationError: work.validationError }
        : {}),
    };
    if (work.materializationRetries) {
      addRetainedWorkCheck(
        checks,
        report,
        work.monitorId,
        work.materializationRetries,
        owner,
      );
    }
    if (work.unretainedObservationLoss) {
      addUnretainedLossCheck(
        checks,
        report,
        work.monitorId,
        work.unretainedObservationLoss,
        owner,
      );
    }
  }
  for (const group of report.orphanedMonitorWork ?? []) {
    const owner: WorkOwner = {
      kind:
        group.monitorKind === 'ephemeral' ? 'retired-ephemeral' : 'definition',
    };
    if (group.materializationRetries) {
      addRetainedWorkCheck(
        checks,
        report,
        group.monitorId,
        group.materializationRetries,
        owner,
      );
    }
    if (group.unretainedObservationLoss) {
      addUnretainedLossCheck(
        checks,
        report,
        group.monitorId,
        group.unretainedObservationLoss,
        owner,
      );
    }
  }

  return checks;
}

/**
 * Who an id's retained work or drop belongs to when it has no healthy rollup,
 * which decides what the user can do about it: a `MONITOR.md` definition that
 * is invalid, removed, unparseable or duplicated; a live ephemeral monitor
 * (no definition file, owned by its declaring session); or a retired
 * (cancelled or reaped) ephemeral monitor, which has no definition to repair
 * and will never observe again, though its retained work may need repair.
 */
type WorkOwner =
  | { kind: 'definition' }
  | { kind: 'live-ephemeral'; sessionId: string; validationError?: string }
  | { kind: 'retired-ephemeral' };

/** The leading clause of a check detail that names a non-definition owner. */
function ownerPrefix(owner: WorkOwner): string {
  switch (owner.kind) {
    case 'definition':
      return '';
    case 'live-ephemeral':
      return `ephemeral monitor of session ${owner.sessionId}; `;
    case 'retired-ephemeral':
      return 'retired ephemeral monitor; ';
  }
}

/** Why there is no definition to repair, for the ephemeral owners. */
const LIVE_EPHEMERAL =
  'It is an ephemeral monitor declared by that session with `agentmonitors watch`, so it has no MONITOR.md definition.';
const RETIRED_EPHEMERAL =
  'It was an ephemeral monitor declared by an agent session and has since been cancelled or reaped: it never had a MONITOR.md definition, so there is no definition to repair, and it will not observe again.';

/**
 * A live ephemeral watch whose persisted scope its source now rejects: every
 * tick skips it and a scope cannot be edited, so nothing it owes can clear.
 * Cancelling and declaring it again restores observation under a new id, but
 * the old id's outstanding drop and retained work stay reported under it.
 */
function rejectedScopeRemediation(validationError: string): string {
  return `Its persisted scope is now rejected by its source (${validationError}), so every tick skips it and no later event can clear this. An ephemeral scope cannot be edited. Cancelling the watch and declaring it again with a valid scope restores observation, but the new declaration gets a new id: this id's outstanding drop and retained work stay reported under its retired id, and this check keeps failing.`;
}

/** When a drop stops failing doctor (002 §2): only a superseding outcome clears it. */
const UNRETAINED_CLEARS =
  'A dropped observation cannot be retried. This check clears once a later event of this monitor materializes for each dropped object key; a drop without an object key clears once a later observation span of this monitor materializes an event and drops nothing.';

/**
 * The shared description of outstanding loss, for the monitor and orphan
 * checks. One wording for every kind of loss (002 §2): the newest loss's own
 * error says why it was dropped, an outbox that could not retain it or a hold
 * that refused it (002 §4.7).
 */
function unretainedLossDetail(loss: UnretainedObservationLoss): string {
  return `observation dropped (${String(loss.count)} outstanding; newest: ${describeUnretainedObservation(loss)} at ${loss.recordedAt.toISOString()}): ${loss.error}`;
}

/**
 * A drop stays a failure when its monitor has no valid, unambiguous current
 * definition, like retained work: it must never vanish with the definition.
 */
function addUnretainedLossCheck(
  checks: DoctorCheck[],
  report: MonitorDoctorReport,
  monitorId: string,
  loss: UnretainedObservationLoss,
  owner: WorkOwner,
): void {
  const inspect = `\`${historyCommand(report, monitorId)}\``;
  const remediation = {
    definition: `Inspect it with ${inspect} and repair the definition or reported failure. ${UNRETAINED_CLEARS}`,
    'live-ephemeral':
      owner.kind === 'live-ephemeral' && owner.validationError !== undefined
        ? `${LIVE_EPHEMERAL} ${rejectedScopeRemediation(owner.validationError)} Inspect what was lost with ${inspect}. A dropped observation cannot be retried.`
        : `${LIVE_EPHEMERAL} Inspect it with ${inspect} and repair the reported failure. ${UNRETAINED_CLEARS}`,
    'retired-ephemeral': `${RETIRED_EPHEMERAL} No later event can supersede this drop, so this check keeps failing; inspect what was lost with ${inspect}. A dropped observation cannot be retried.`,
  }[owner.kind];
  checks.push({
    name: `dropped-observation:${monitorId}`,
    status: 'fail',
    detail: `${ownerPrefix(owner)}${unretainedLossDetail(loss)}`,
    remediation,
  });
}

/** A stopped monitor: inspect the retry, then re-arm or skip it (005 `monitor retry`). */
function terminalRemediation(
  report: MonitorDoctorReport,
  monitorId: string,
  summary: MaterializationRetrySummary | undefined,
): string {
  const inspect = `Inspect safe retry details with \`${explainCommand(report, monitorId)}\` and repair the reported failure.`;
  const repairs = retryRepairCommands(report, monitorId, summary);
  return repairs ? `${inspect} ${retryRepairSentence(repairs)}` : inspect;
}

/**
 * Retained work without one valid current definition. A terminal record can
 * be re-armed or skipped like any other; only a monitor that is ticked again
 * ever drains a re-armed or pending record, so skipping is the way to clear
 * work whose monitor will not run.
 */
function retainedWorkRemediation(
  report: MonitorDoctorReport,
  monitorId: string,
  summary: MaterializationRetrySummary,
  inspect: string,
  owner: WorkOwner,
): string {
  const repairs = retryRepairCommands(report, monitorId, summary);
  const drains =
    owner.kind === 'retired-ephemeral'
      ? 'Its pending retries are still attempted when due, but only while a daemon ticks this workspace; the events they produce go to the declaring session only, and to no session once that session has ended or expired. A terminal retry stops the drain until it is re-armed or skipped.'
      : 'Retained work drains only while this monitor is ticked with a valid definition.';
  return repairs
    ? `${inspect} ${drains} Re-arm the terminal retry with \`${repairs.rearm}\`, or give it up as a recorded loss with \`${repairs.skip}\`.`
    : `${inspect} ${drains}`;
}

/** Recovery obligations remain failures even without one valid current definition. */
function addRetainedWorkCheck(
  checks: DoctorCheck[],
  report: MonitorDoctorReport,
  monitorId: string,
  summary: MaterializationRetrySummary,
  owner: WorkOwner,
): void {
  if (summary.pending === 0 && summary.terminal === 0) {
    return;
  }
  // `monitor explain <id>` still lists an ephemeral monitor's retained record
  // IDs (its definition stage fails, its retry section does not), in text and
  // in the structured formats alike.
  const listed = `Inspect its retained record IDs with \`${explainCommand(report, monitorId)}\` (its definition stage reports no MONITOR.md, which is expected) and its observations with \`${historyCommand(report, monitorId)}\`.`;
  const remediation = {
    definition: `Inspect retained record IDs with \`${explainCommand(report, monitorId)}\` and repair the definition or reported failure.`,
    'live-ephemeral':
      owner.kind === 'live-ephemeral' && owner.validationError !== undefined
        ? `${LIVE_EPHEMERAL} ${rejectedScopeRemediation(owner.validationError)} ${listed}`
        : `${LIVE_EPHEMERAL} ${listed}`,
    'retired-ephemeral': `${RETIRED_EPHEMERAL} ${listed}`,
  }[owner.kind];
  checks.push({
    name: `retry-outbox:${monitorId}`,
    status: 'fail',
    detail: `${ownerPrefix(owner)}retained materialization work  retry-outbox=${String(summary.pending)}/${String(summary.terminal)}  bytes=${String(summary.bytes)}`,
    remediation: retainedWorkRemediation(
      report,
      monitorId,
      summary,
      remediation,
      owner,
    ),
  });
}

/**
 * The five-field transport summary line (`pid`/`version`/`workspace`/
 * `socket`/`last-delivery`), shared by both places that render it: the
 * `transport:<name>` check detail below and the human-readable
 * `Delivery transports:` block's `transportLine`. Extracted so the two never
 * silently drift apart field-by-field.
 */
function transportSummary(transport: TransportStatus): string {
  const bound = transport.boundTo;
  return [
    `pid=${String(bound?.pid ?? 0)}`,
    `version=${transport.version ?? 'unknown'}`,
    `workspace=${bound?.workspacePath ?? 'unknown'}`,
    `socket=${bound?.socketPath ?? 'unknown'}`,
    `last-delivery=${transport.lastDelivery ?? 'never'}`,
  ].join('  ');
}

/** Remediation for a transport that has never reported in for this workspace. */
function notConfiguredRemediation(transport: TransportName): string {
  return transport === 'hook'
    ? "Submit a prompt in a Claude Code session in this workspace — the `UserPromptSubmit` hook runs `agentmonitors hook deliver` and writes this transport's first heartbeat. If a prompt has already been submitted and this still shows, the plugin hooks are not installed."
    : 'Start (or reconnect) a Claude Code session in this workspace so `agentmonitors channel serve` boots and writes its heartbeat. The channel is optional — the hook transport keeps delivering meanwhile.';
}

/**
 * Append the delivery-transport checks (issue #425) — "what is the listening
 * method for this session, and is it healthy?".
 *
 * Provenance mismatches fail whenever reported. Other route defects fail
 * their checks only when an active lead lacks delivery. Workspaces with no
 * active lead and sessions waiting for their first heartbeat can remain idle
 * (005 §15).
 */
function transportChecks(
  health: DeliveryTransportHealth,
  hasLeadSession: boolean,
  hasClaudeLead: boolean,
  workspaceEnabled: boolean,
): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const anyConfigured = health.transports.some(
    (transport) => transport.configured,
  );
  const newerSchema = health.pipelineProblems.find(
    (problem) => problem.code === 'heartbeat-newer-schema',
  );

  for (const transport of health.transports) {
    const name = `transport:${transport.name}`;
    if (!transport.configured) {
      if (health.registryUnverified) {
        checks.push({
          name,
          status: hasLeadSession ? 'fail' : 'skip',
          detail: `${transport.name} route is unverified because the transport registry could not be inspected.`,
        });
        continue;
      }
      checks.push({
        name,
        status: hasLeadSession ? 'idle' : 'skip',
        // The pipeline advisory explains the format once. Each row still
        // tells the reader how to check the route they intend to use.
        detail: newerSchema
          ? `${transport.name} heartbeat evidence is unknown for this workspace.`
          : hasLeadSession
            ? `No ${transport.name} transport has reported in for this workspace. Either it has not run yet (the hook transport records itself on the first prompt of a session; the channel is optional), or it is running under a different HOME/data root and is invisible from here.`
            : `No ${transport.name} transport has reported in (expected when no agent session is currently open).`,
        // Idle is not the same as "nothing to do" — the reader who hits this
        // first (every fresh setup) still needs a concrete next step, not a
        // bare status glyph (005 §15).
        remediation:
          !hasClaudeLead && health.codexRoutes.length > 0
            ? transport.name === 'hook'
              ? 'Submit a prompt in the Codex session and check `agentmonitors hook deliver --host codex` is installed.'
              : 'The Claude channel is not used by Codex sessions.'
            : notConfiguredRemediation(transport.name),
      });
      continue;
    }

    const summary = transportSummary(transport);
    const blocking = transport.problems.filter(
      (problem) =>
        problem.blocksDoctor ??
        (hasLeadSession &&
          !health.deliverable &&
          failsTransportCheck(problem.code)),
    );

    if (!hasLeadSession && blocking.length === 0) {
      checks.push({
        name,
        status: 'idle',
        detail: `${summary}  (no lead session is currently open for this workspace, so its health is not being evaluated right now)`,
        remediation:
          'Open a Claude Code session in this workspace — the SessionStart hook registers a lead session automatically. Re-run `agentmonitors doctor` once one is open to get a live verdict for this transport.',
      });
      continue;
    }

    if (blocking.length === 0) {
      const unproven = transport.problems.some(
        (problem) => problem.code === 'channel-route-unproven',
      );
      checks.push({
        name,
        status: 'pass',
        detail: unproven
          ? `${summary}  (route unproven, so not counted as listening)`
          : summary,
      });
      continue;
    }
    checks.push({
      name,
      status: 'fail',
      // Every problem is named with its own code so two simultaneous
      // degradations never read as one generic failure.
      detail: `${summary}\n    ${blocking.map((problem) => `[${problem.code}] ${problem.detail}`).join('\n    ')}`,
      remediation: blocking.map((problem) => problem.remediation).join(' '),
    });
  }

  const suppression = health.pipelineProblems.find(
    (problem) => problem.code === 'reminders-suppressed',
  );
  // Upgrading interprets the advisory evidence. The verdict points to
  // actions that can restore delivery.
  const deliveryRemediation = health.remediation.filter(
    (step) => step !== newerSchema?.remediation,
  );

  // `idle` only when there is genuinely nothing to judge: no session open, or
  // a session with no readable transport record and no blocking pipeline
  // problem. A blocking problem (muted reminders, a down daemon) is a real,
  // live degradation that must fail even before a transport registers —
  // otherwise the worst case, suppression on a workspace with no heartbeat yet,
  // would exit 0 while nothing can ever arrive.
  const idleVerdict =
    (!hasLeadSession &&
      !health.registryUnverified &&
      !health.pipelineProblems.some(
        (problem) => problem.code === 'delivery-diagnosis-unavailable',
      )) ||
    (!anyConfigured &&
      (workspaceEnabled || !hasLeadSession) &&
      health.codexRoutes.length === 0 &&
      health.pipelineProblems.every((problem) =>
        isAdvisoryProblem(problem.code),
      ));
  checks.push({
    name: 'delivery-verdict',
    status: idleVerdict ? 'idle' : health.deliverable ? 'pass' : 'fail',
    detail: health.verdict,
    ...(health.deliverable
      ? {}
      : {
          remediation:
            suppression?.remediation ??
            health.pipelineProblems.find(
              (problem) => problem.code === 'registry-unverified',
            )?.remediation ??
            health.pipelineProblems.find(
              (problem) => problem.code === 'delivery-diagnosis-unavailable',
            )?.remediation ??
            (health.uncoveredRemediation.length > 0
              ? health.uncoveredRemediation.join(' ')
              : undefined) ??
            (deliveryRemediation.length > 0
              ? deliveryRemediation.join(' ')
              : health.codexRoutes.length > 0
                ? 'Submit a prompt in the Codex session and check that its hook is installed.'
                : 'Open a Claude Code session in this workspace so a delivery transport registers itself.'),
        }),
  });

  // A session opened before the project is enabled registers nothing, so every
  // hint that asks for one has to say to enable first.
  return workspaceEnabled
    ? checks
    : checks.map((check) =>
        // The daemon-unreachable problem already says to enable first.
        check.remediation &&
        !check.remediation.startsWith('Enable monitoring first')
          ? { ...check, remediation: `${ENABLE_FIRST} ${check.remediation}` }
          : check,
      );
}

/**
 * The human-readable "Delivery transports" block (issue #425 §2). Rendered
 * above the check list because it answers the question a reader arrived with —
 * "will I be told?" — before the per-monitor detail.
 */
function renderTransportSection(health: DeliveryTransportHealth): string[] {
  const lines: string[] = ['Delivery transports:'];
  const newerSchemaPresent = health.pipelineProblems.some(
    (problem) => problem.code === 'heartbeat-newer-schema',
  );
  for (const transport of health.transports) {
    lines.push(
      `  ${transportLine(transport, health.registryUnverified, newerSchemaPresent)}`,
    );
    for (const problem of transport.problems) {
      // Pipeline-wide problems are printed once below the rows (from
      // `pipelineProblems`), so a single down daemon does not read as one
      // problem per transport.
      if (isSharedProblem(problem.code)) continue;
      lines.push(`      ! [${problem.code}] ${problem.detail}`);
      lines.push(`        ↳ ${problem.remediation}`);
    }
  }
  // Read from `pipelineProblems`, NOT from the transports: these must stay
  // visible when no transport has reported in at all, which is exactly when
  // muted reminders would otherwise vanish behind "nothing is listening".
  for (const problem of health.pipelineProblems) {
    lines.push(`  ! [${problem.code}] ${problem.detail}`);
    lines.push(`    ↳ ${problem.remediation}`);
  }
  lines.push(`  status: ${health.verdict}`);
  return lines;
}

/** Use readable route evidence when available; newer records have no known route binding. */
function transportLine(
  transport: TransportStatus,
  registryUnverified: boolean,
  newerSchemaPresent: boolean,
): string {
  if (!transport.configured) {
    const state = registryUnverified
      ? 'unverified (registry unavailable)'
      : newerSchemaPresent
        ? 'unknown (newer heartbeat format)'
        : 'not reporting';
    return `${transport.name}: ${state}`;
  }
  if (
    transport.name === 'hook' &&
    transport.problems.some(
      (problem) => problem.code === 'hook-workspace-disabled',
    )
  )
    return 'hook: disabled (workspace monitoring is disabled)';
  const state = transport.running ? 'running' : 'stale';
  const route = transport.route
    ? `  ${channelRouteLabel(transport.route)}`
    : '';
  return `${transport.name}: ${state}  ${transportSummary(transport)}${route}`;
}

/** Idle delivery on the pinned Codex host uses hooks regardless of active push availability. */
const CODEX_IDLE_ROUTE = {
  idleDelivery: 'hooks',
  wakeOnDelivery: 'no effect on Codex 0.172.0',
} as const;

/** Report the idle route even when a live binding could not be verified. */
function codexSessions(
  health: DeliveryTransportHealth,
  report: CliDoctorReport,
) {
  return health.codexRoutes.map((route) => ({
    ...route,
    hostMode: report.codexDelivery?.find(
      (session) => session.hostSessionId === route.hostSessionId,
    )?.hostMode ?? { mode: 'unknown' as const },
    ...CODEX_IDLE_ROUTE,
  }));
}

function renderText(
  report: CliDoctorReport,
  checks: DoctorCheck[],
  workspace: string,
  daemonRunning: boolean,
  socketPath: string,
  health: DeliveryTransportHealth,
  environment: EnvironmentReport,
  hasLeadSession: boolean,
  mayNeverFire: readonly string[],
): string {
  const lines: string[] = [];
  // The banner names the real invocation ("agentmonitors doctor"), not the
  // "AgentMon" product short-name, so it never reads as a command a user
  // could type but that would actually fail (issue #338, item 5: the binary
  // is `agentmonitors`; "AgentMon" is prose-only).
  lines.push('agentmonitors doctor');
  lines.push(`Workspace: ${workspace}`);
  lines.push(`Monitors:  ${report.monitorsDir}`);
  lines.push(
    `Daemon:    ${daemonRunning ? 'running' : 'not running'} (${socketPath})`,
  );
  lines.push('');
  lines.push(renderEnvironment(environment));
  lines.push('');
  lines.push(...renderTransportSection(health));
  for (const session of codexSessions(health, report)) {
    lines.push(
      `Codex ${JSON.stringify(session.hostSessionId)}: ${session.route}${session.degraded ? ' (degraded)' : ''}.`,
    );
    lines.push(
      `  Host mode: ${session.hostMode.mode}${session.hostMode.cause ? ` (${session.hostMode.cause})` : ''}.`,
    );
    if (session.hostMode.fix) lines.push(`  ${session.hostMode.fix}`);
    lines.push(
      `  Idle delivery goes through ${session.idleDelivery}. wake-on-delivery has ${session.wakeOnDelivery}.`,
    );
    lines.push('  Push is active-turn-only.');
    if (session.reason) lines.push(`  ${session.reason}`);
    if (session.remediation) lines.push(`  ${session.remediation}`);
  }
  lines.push('');
  for (const check of checks) {
    lines.push(`${STATUS_GLYPH[check.status]} ${check.name}: ${check.detail}`);
    if (check.remediation) lines.push(`    ↳ ${check.remediation}`);
  }
  // Holds are independent of parsed rollups: a rejected or missing definition
  // must still name accepted work and what allows the runtime to release it.
  for (const hold of report.heldNotifyWork ?? []) {
    lines.push(`Held notify work ${hold.monitorId}: ${hold.reason}`);
  }
  for (const receipt of report.heldNotifyDispositions ?? []) {
    lines.push(
      `Notify disposition ${receipt.monitorId}: ${receipt.disposition}; discarded ${String(receipt.observations)} accepted observation(s) at ${receipt.recordedAt}.`,
    );
  }
  // Outboxes have one location in the core report. Render records separately
  // from definition health so invalid/absent definitions cannot hide them.
  for (const group of [
    ...report.monitors.flatMap((monitor) =>
      monitor.materializationRetries
        ? [{ monitorId: monitor.id, summary: monitor.materializationRetries }]
        : [],
    ),
    ...[
      ...(report.ephemeralMonitorWork ?? []),
      ...(report.orphanedMonitorWork ?? []),
    ].flatMap((work) =>
      work.materializationRetries
        ? [{ monitorId: work.monitorId, summary: work.materializationRetries }]
        : [],
    ),
  ]) {
    if (group.summary.records.length === 0) {
      continue;
    }
    lines.push(
      `Retry outbox ${group.monitorId}: pending=${String(group.summary.pending)}  terminal=${String(group.summary.terminal)}  bytes=${String(group.summary.bytes)}`,
    );
    lines.push(...retryRecordLines(group.summary));
  }
  const passed = checks.filter((check) => check.status === 'pass').length;
  const failed = checks.filter((check) => check.status === 'fail').length;
  const skipped = checks.filter((check) => check.status === 'skip').length;
  const idle = checks.filter((check) => check.status === 'idle').length;
  const warned = checks.filter((check) => check.status === 'warn').length;
  lines.push('');
  lines.push(LEGEND);
  lines.push(
    `Summary: ${String(passed)} passed, ${String(failed)} failed, ${String(skipped)} skipped, ${String(idle)} idle${warned > 0 ? `, ${String(warned)} warned` : ''}.`,
  );
  lines.push(
    verdictLine(
      checks,
      daemonRunning,
      daemonRunning &&
        servesWorkspace(report.daemonWorkspacePath, report.workspacePath) ===
          false,
      hasLeadSession,
      health,
      mayNeverFire,
    ),
  );
  return lines.join('\n');
}

/**
 * Stable, documented machine shape (criterion 4; spec 005 §"doctor"). Dates are
 * ISO strings or `null`; `ok` is `true` iff no check failed.
 */
function toJson(
  report: CliDoctorReport,
  hasActiveLeadSession: boolean,
  checks: DoctorCheck[],
  workspace: string,
  daemonRunning: boolean,
  socketPath: string,
  health: DeliveryTransportHealth,
  environment: EnvironmentReport,
): string {
  const passed = checks.filter((check) => check.status === 'pass').length;
  const failed = checks.filter((check) => check.status === 'fail').length;
  const skipped = checks.filter((check) => check.status === 'skip').length;
  const idle = checks.filter((check) => check.status === 'idle').length;
  const warned = checks.filter((check) => check.status === 'warn').length;
  const codexDelivery = codexSessions(health, report);
  const payload = {
    ok: failed === 0,
    generatedAt: report.generatedAt.toISOString(),
    workspace,
    environment,
    monitorsDir: report.monitorsDir,
    daemon: { running: daemonRunning, socketPath },
    // ACTIVE lead sessions only (issue #425 review, round 5): `report.leadSessions`
    // includes sessions a prior `session close` already marked `dormant`, which
    // is not a live recipient — see `buildChecks`'s doc comment for why every
    // gate in this command must agree on the same active set.
    leadSession: hasActiveLeadSession,
    ...(codexDelivery.length > 0 ? { codexDelivery } : {}),
    // Delivery-transport health (issue #425). `deliveryWillReachThisSession`
    // names the listening METHOD; `deliverable` answers "will anything actually
    // arrive right now" — they differ precisely in the suppression case, which
    // is the one that hid a broken CI signal in the field.
    transports: health.transports.map((transport) => ({
      name: transport.name,
      configured:
        health.registryUnverified && !transport.configured
          ? null
          : transport.configured,
      running:
        health.registryUnverified && !transport.configured
          ? null
          : transport.running,
      healthy:
        health.registryUnverified && !transport.configured
          ? null
          : transport.healthy,
      boundTo: transport.boundTo ?? null,
      version: transport.version ?? null,
      lastDelivery: transport.lastDelivery,
      ...(transport.route ? { route: transport.route } : {}),
      problems: transport.problems.map((problem) => ({
        code: problem.code,
        detail: problem.detail,
        remediation: problem.remediation,
      })),
    })),
    pipelineProblems: health.pipelineProblems.map((problem) => ({
      code: problem.code,
      detail: problem.detail,
      remediation: problem.remediation,
    })),
    deliveryWillReachThisSession: health.deliveryWillReachThisSession,
    deliverable: health.deliverable,
    verdict: health.verdict,
    remediation: health.remediation,
    checks: checks.map((check) => ({
      name: check.name,
      status: check.status,
      detail: check.detail,
      remediation: check.remediation ?? null,
    })),
    heldNotifyWork: report.heldNotifyWork ?? [],
    heldNotifyDispositions: report.heldNotifyDispositions ?? [],
    ...(report.notifyStateErrors
      ? { notifyStateErrors: report.notifyStateErrors }
      : {}),
    ...(report.eventTagErrors ? { eventTagErrors: report.eventTagErrors } : {}),
    orphanedMonitorWork: report.orphanedMonitorWork ?? [],
    ephemeralMonitorWork: report.ephemeralMonitorWork ?? [],
    parseErrors: report.parseErrors,
    duplicateIds: report.duplicateIds,
    monitors: report.monitors.map((monitor) => ({
      id: monitor.id,
      sourceType: monitor.sourceName,
      urgency: monitor.urgency,
      valid: monitor.valid,
      validationError: monitor.validationError ?? null,
      warnings: monitor.warnings ?? [],
      lastObservedAt: monitor.lastObservedAt
        ? monitor.lastObservedAt.toISOString()
        : null,
      neverObserved: monitor.neverObserved,
      nextDueAt: monitor.nextDueAt ? monitor.nextDueAt.toISOString() : null,
      cadence: monitor.cadence,
      lastEventAt: monitor.lastEventAt
        ? monitor.lastEventAt.toISOString()
        : null,
      delivery: deliveryCountsForOutput(monitor),
      ...(retryOutboxFor(report, monitor)
        ? { materializationRetries: retryOutboxFor(report, monitor) }
        : {}),
      unretainedObservationLoss: monitor.unretainedObservationLoss
        ? {
            ...monitor.unretainedObservationLoss,
            recordedAt:
              monitor.unretainedObservationLoss.recordedAt.toISOString(),
          }
        : null,
    })),
    summary: {
      passed,
      failed,
      skipped,
      idle,
      ...(warned > 0 ? { warned } : {}),
    },
  };
  return JSON.stringify(payload, null, 2);
}

/** The result of asking the daemon for every lead session's delivery diagnosis. */
interface DeliveryDiagnosisResult {
  diagnoses: HookDeliveryDiagnosis[];
  /** A connection failure revokes the daemon snapshot used by the report. */
  connectionError?: string;
  /**
   * Ids of lead sessions for which at least one lifecycle's diagnosis could
   * not be obtained because of an operational error, such as a transient
   * connection failure mid-report.
   */
  unavailableSessionIds: string[];
}

/**
 * Ask the daemon why delivery would be withheld for each lead session, at both
 * reminder lifecycles.
 *
 * Both are queried because the two bands are held at different lifecycles
 * (normal at `turn-interruptible`, low at `turn-idle`, 002 §9.2/§9.3) — asking
 * only one would silently miss the other band's suppression, which is the exact
 * class of blind spot this surface exists to close.
 *
 * A daemon that cannot confirm scope invalidates the report. Operational
 * failures record their session in `unavailableSessionIds` so
 * {@link computeTransportHealth} cannot report confirmed delivery for it.
 *
 * Takes the caller's ACTIVE lead sessions, not the whole report (issue #425
 * review, round 5): `MonitorDoctorReport.leadSessions` includes sessions a
 * prior `session close` already marked `dormant`, which have no live host
 * process to answer for. Diagnosing a dormant session's suppression state
 * either hangs the RPC on a session that will never respond or, worse,
 * spuriously flags it `unavailable` and forces `deliverable: false` for a
 * session nobody is asking about anymore — every caller must pass the same
 * active set `buildChecks`/`computeTransportHealth` use.
 */
// Exported for unit testing (doctor.test.ts) — not part of the CLI's public
// surface, which is `doctorCommand` alone.
export async function gatherDeliveryDiagnoses(
  leadSessions: readonly AgentSessionRecord[],
  socketPath: string,
  workspacePath?: string,
): Promise<DeliveryDiagnosisResult> {
  const unavailableSessionIds = new Set<string>();
  let connectionError: string | undefined;
  const pairs = leadSessions.flatMap((session) =>
    (['turn-interruptible', 'turn-idle'] as const).map((lifecycle) => ({
      session,
      lifecycle,
    })),
  );
  const results = await Promise.all(
    pairs.map(async ({ session, lifecycle }) => {
      try {
        return await diagnoseHookDeliveryClient(
          session.id,
          lifecycle,
          socketPath,
          workspacePath,
        );
      } catch (error) {
        if (
          error instanceof UnconfirmedWorkspaceScopeError ||
          error instanceof DaemonUnsupportedRequestError
        ) {
          throw error;
        }
        if (error instanceof DaemonConnectionError)
          connectionError = error.message;
        unavailableSessionIds.add(session.id);
        return undefined;
      }
    }),
  );
  const diagnoses = results.filter(
    (diagnosis): diagnosis is HookDeliveryDiagnosis => diagnosis !== undefined,
  );
  return {
    diagnoses,
    unavailableSessionIds: [...unavailableSessionIds],
    ...(connectionError ? { connectionError } : {}),
  };
}

/**
 * Host session ids of the leads that declare an ephemeral monitor. The
 * persisted store answers when there is no daemon to ask (`socketPath` is
 * undefined) or the daemon's listing fails.
 */
async function ephemeralHostSessionIds(
  leads: readonly AgentSessionRecord[],
  socketPath: string | undefined,
  readStored: (sessionId: string) => readonly unknown[],
): Promise<string[]> {
  const declaring = await Promise.all(
    leads.map(async (session) => {
      let watches: readonly unknown[];
      try {
        watches =
          socketPath === undefined
            ? readStored(session.id)
            : await listWatchClient(session.id, socketPath);
      } catch (error) {
        if (socketPath === undefined) throw error;
        watches = readStored(session.id);
      }
      return watches.length > 0 ? [session.hostSessionId] : [];
    }),
  );
  return declaring.flat();
}

/**
 * Whether anything, even a dangling symlink, occupies `target`. A file standing
 * in the path (ENOTDIR) means nothing can be there; any other error is treated
 * as present so opening it reports the error.
 */
function pathEntryExists(target: string): boolean {
  try {
    return lstatSync(target, { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOTDIR';
  }
}

export const doctorCommand = new Command('doctor')
  .description(
    'Diagnose workspace monitoring health: run named checks and a per-monitor rollup',
  )
  .option(
    '--dir <path>',
    'Directory containing monitor definitions (defaults to <workspace>/.claude/monitors)',
  )
  .option(
    '--workspace <path>',
    'Workspace path to diagnose (defaults to the enclosing project of the current directory)',
  )
  .option('--socket <path>', 'Unix domain socket path for the daemon')
  .option('--json', 'Output JSON')
  .addOption(
    new Option('--format <format>', 'Output format')
      .choices(['text', 'json'])
      .default('text'),
  )
  .action(
    async (options: {
      dir?: string;
      workspace?: string;
      socket?: string;
      format: string;
      json?: boolean;
    }) => {
      const json = options.json === true || options.format === 'json';
      const workspace = path.resolve(options.workspace ?? findWorkspaceRoot());
      const monitorsDir = options.dir
        ? path.resolve(options.dir)
        : workspaceMonitorsDir(workspace);

      const state = readLocalState(workspace);
      const dataRoot = resolveDataRootInfo();
      const dataRootRealPath = resolvePathIdentity(
        dataRoot.path,
        environmentSystem.realpath,
      );
      let environment = collectEnvironment({
        argv: process.argv,
        cliRealPath: loadedCliPath,
        env: process.env,
        dataRoot,
        dataRootRealPath,
        localState: state,
        cliVersion: getCliVersion(),
        daemonVersion: undefined,
        channelVersion: undefined,
        ...environmentSystem,
      });
      const reportDoctorError = (message: string): void => {
        if (json) console.log(JSON.stringify({ error: message, environment }));
        else
          console.error(`${renderEnvironment(environment)}\nError: ${message}`);
        process.exitCode = 1;
      };
      try {
        const dbPath = resolveWorkspaceDbPath(workspace, state);
        // Resolve the socket the same way manual daemon commands do — an enabled
        // workspace's persisted socket reaches the same daemon the plugin uses —
        // then a concrete path used both for the report call and for display.
        const socketPath = resolveSocketPath(
          resolveManualDaemonSocketPath(options.socket, workspace) ??
            options.socket,
        );
        const derivedSocket = resolveSocketPath(
          workspacePaths(workspace).socket,
        );
        environment = collectEnvironment({
          argv: process.argv,
          cliRealPath: loadedCliPath,
          env: process.env,
          dataRoot,
          dataRootRealPath,
          localState: state,
          cliVersion: getCliVersion(),
          daemonVersion: undefined,
          channelVersion: undefined,
          socketPath,
          dbPath,
          derivedSocket,
          ...environmentSystem,
        });

        // Doctor never mutates state (005 §15). Opening a database that does
        // not exist yet would create it and its data directory, and fail with
        // a raw ENOENT where that directory cannot be created (issue #799).
        // Nothing at the path means no persisted state, and an unusable path
        // is already a failed `database-path-unusable` check, so an empty
        // in-memory store yields the report without touching the filesystem.
        // Any other existing entry is opened as before, so its error is
        // reported rather than masked by an empty store.
        const offlineDbPath = (): string =>
          dbPath !== ':memory:' &&
          (!pathEntryExists(dbPath) ||
            environment.findings.some(
              ({ code }) => code === 'database-path-unusable',
            ))
            ? ':memory:'
            : dbPath;

        // Prefer the LIVE daemon's own connection when one is reachable
        // (issue #373): a separate reader connection opened fresh against the
        // same SQLite file can lag behind a live writer connection's commits
        // (WAL visibility across processes is not instantaneous the way
        // same-connection reads are), which under-reported `last-observed`/
        // `last-event`/delivery counts after a real delivery. The offline read
        // is available only if the initial request could not be sent.
        let daemonRunning: boolean;
        // Captured only on the fallback path, so it can be threaded into the
        // `daemon-reachable` detail (issue #382) — undefined on the happy
        // path where there is nothing to report.
        let daemonErrorMessage: string | undefined;
        let report: CliDoctorReport;
        try {
          report = await doctorReportClient(
            { monitorsDir, workspacePath: workspace },
            socketPath,
          );
          daemonRunning = true;
        } catch (error) {
          if (!(error instanceof DaemonConnectionError)) throw error;
          if (error.requestSent) {
            reportDoctorError(
              `The selected daemon did not reply after the request was sent. ${error.message}`,
            );
            return;
          }
          daemonRunning = false;
          daemonErrorMessage = error.message;
          report = await doctorReportInProcess(
            { monitorsDir, workspacePath: workspace },
            offlineDbPath(),
          );
        }

        // ACTIVE leads only (issue #425 review, round 3, tightened round 5):
        // `report.leadSessions` is every lead session ever registered for this
        // workspace, including ones a prior `session.close` already marked
        // `dormant`. A dormant session has no live host process to deliver
        // to, so counting it let a merely-fresh heartbeat (its TTL had not
        // yet lapsed, or a NEW session's hook already left its own record)
        // report `deliverable: true` for a
        // recipient nothing can actually reach. Derived ONCE here and threaded
        // through every check/diagnosis/JSON field that gates on "is a
        // session currently open" — see `buildChecks`'s doc comment for why a
        // second, independently-filtered copy is exactly the bug this fixes.
        let activeLeadSessions = report.leadSessions.filter(
          (session) => session.status === 'active',
        );

        // Delivery-transport health (issue #425). The suppression verdict is a
        // LIVE question — it depends on which unread events are currently
        // claimed — so it is only asked when the daemon answered; the persisted
        // fallback state cannot compute it. When it is unavailable the surface
        // reports the down daemon instead, which is the dominant problem anyway.
        const diagnosisResult = daemonRunning
          ? await gatherDeliveryDiagnoses(
              activeLeadSessions,
              socketPath,
              workspace,
            )
          : { diagnoses: [], unavailableSessionIds: [] };
        const initiallyDiagnosed = new Set(
          activeLeadSessions.map((session) => session.id),
        );
        const registry = readTransportHeartbeatsResult();
        const registryPath = transportRegistryDir();
        const registryAdvice = registry.readFailed
          ? registryFailureAdvice(registryPath)
          : undefined;
        // The push snapshot must follow diagnosis, which may outlive the app-server connection.
        let codexDelivery: CliDoctorReport['codexDelivery'];
        let recipientSnapshotUnavailable = false;
        if (daemonRunning) {
          try {
            const latest = await doctorReportClient(
              { monitorsDir, workspacePath: workspace },
              socketPath,
            );
            codexDelivery = latest.codexDelivery;
            report = latest;
            daemonRunning = true;
            daemonErrorMessage = undefined;
            activeLeadSessions = latest.leadSessions.filter(
              (session) => session.status === 'active',
            );
          } catch (error) {
            if (
              error instanceof UnconfirmedWorkspaceScopeError ||
              error instanceof DaemonUnsupportedRequestError
            ) {
              throw error;
            }
            recipientSnapshotUnavailable = true;
            if (error instanceof DaemonConnectionError) {
              daemonRunning = false;
              daemonErrorMessage = error.message;
            } else {
              daemonErrorMessage =
                error instanceof Error ? error.message : String(error);
            }
          }
        }
        const activeIds = new Set(
          activeLeadSessions.map((session) => session.id),
        );
        const diagnoses = diagnosisResult.diagnoses.filter((diagnosis) =>
          activeIds.has(diagnosis.sessionId),
        );
        const unavailableSessionIds = [
          ...new Set([
            ...diagnosisResult.unavailableSessionIds.filter((id) =>
              activeIds.has(id),
            ),
            ...activeLeadSessions
              .filter((session) => !initiallyDiagnosed.has(session.id))
              .map((session) => session.id),
          ]),
        ];
        const { monitors: validMonitors } = await checkMonitors(monitorsDir);
        const staticWarnings = await collectStaticWarnings(
          validMonitors,
          workspace,
        );
        const checks = buildChecks(
          report,
          activeLeadSessions,
          state.enabled,
          daemonRunning,
          socketPath,
          staticWarnings,
          daemonErrorMessage,
          daemonRunning ? report.daemonWorkspacePath : undefined,
        );
        const codexHome = process.env['CODEX_HOME'];
        checks.push(
          checkCodexHooks(
            workspace,
            codexHome === undefined || codexHome === ''
              ? path.join(os.homedir(), '.codex')
              : codexHome,
            undefined,
            activeLeadSessions.some((session) => session.adapter === 'codex'),
            report.leadSessions.some((session) => session.adapter === 'codex'),
          ),
        );

        const diagnosedCli = environment.binary.resolved;
        const health = computeTransportHealth({
          workspacePath: workspace,
          workspaceEnabled: state.enabled,
          hookSocketPath: resolveHookSocket(state),
          socketPath,
          daemonRunning,
          ...(recipientSnapshotUnavailable
            ? { recipientSnapshotUnavailable }
            : {}),
          ...(daemonErrorMessage ? { daemonErrorMessage } : {}),
          leadHostSessionIds: activeLeadSessions.map(
            (session) => session.hostSessionId,
          ),
          leadSessions: activeLeadSessions,
          ...(codexDelivery ? { codexDelivery } : {}),
          // A PURE read (issue #425 review): `doctor` never reaps. Reaping
          // here let the diagnostic erase its own evidence — a second run
          // found no record and exited 0 with nothing actually recovered —
          // and contradicted 005 §15's "diagnoses only, never mutates".
          heartbeats: registry.records,
          newerSchemaPresent: registry.newerSchemaPresent,
          ...(registry.readFailed
            ? {
                registryFailure: {
                  path: registryPath,
                  ...registryAdvice,
                  remediation:
                    registryAdvice?.remediation ??
                    'Check access to the transport registry.',
                },
              }
            : {}),
          diagnoses,
          diagnosisUnavailableSessionIds: unavailableSessionIds,
          cliVersion: getCliVersion(),
          ...(diagnosedCli
            ? {
                expectedCli: {
                  path: diagnosedCli,
                  matches: (recordedPath: string) =>
                    resolvePathIdentity(
                      recordedPath,
                      environmentSystem.realpath,
                    ) === diagnosedCli,
                },
              }
            : {}),
          // Supplied by the caller, not read inside `computeTransportHealth`
          // (issue #425 review): the function's own doc claims purity ("every
          // value is passed in"), but reading `os.homedir()`/`resolveDataRoot()`
          // live inside `bindingProblems` broke that claim — `doctor` is the
          // one place that should resolve "what do WE expect", exactly like
          // `socketPath` above.
          expectedHome: os.homedir(),
          expectedDataRoot: resolveDataRoot(),
          resolveDataRootIdentity: (root) =>
            resolvePathIdentity(root, environmentSystem.realpath),
          now: new Date(),
        });
        const hasActiveLeadSession = activeLeadSessions.length > 0;
        checks.push(
          ...transportChecks(
            health,
            hasActiveLeadSession,
            activeLeadSessions.some((session) => session.adapter !== 'codex'),
            state.enabled,
          ),
        );

        const claudeLeads = activeLeadSessions.filter(
          (session) => session.adapter !== 'codex',
        );
        checks.push(
          ...(await checkChannelWorkspaces({
            heartbeats: registry.records,
            workspacePath: workspace,
            workspaceHasMonitors:
              report.monitors.length > 0 ||
              report.parseErrors.length > 0 ||
              report.duplicateIds.length > 0,
            leadHostSessionIds: claudeLeads.map(
              (session) => session.hostSessionId,
            ),
            ephemeralHostSessionIds: await ephemeralHostSessionIds(
              claudeLeads,
              daemonRunning ? socketPath : undefined,
              (sessionId) =>
                listWatchInProcess(sessionId, offlineDbPath(), workspace),
            ),
            now: new Date(),
          })),
        );

        environment = collectEnvironment({
          argv: process.argv,
          cliRealPath: loadedCliPath,
          env: process.env,
          dataRoot,
          dataRootRealPath,
          localState: state,
          cliVersion: getCliVersion(),
          daemonVersion: daemonRunning ? report.daemonVersion : undefined,
          daemonBinary: daemonRunning ? report.daemonBinary : undefined,
          daemonDataRoot: daemonRunning ? report.daemonDataRoot : undefined,
          daemonDbPath: daemonRunning ? report.daemonDbPath : undefined,
          socketPath,
          dbPath,
          derivedSocket,
          channelVersion: health.transports.find(
            (transport) => transport.name === 'channel',
          )?.version,
          ...environmentSystem,
        });

        for (const { code, detail, remediation } of environment.findings) {
          if (failsWorkspaceChecks(code)) {
            checks.push({ name: code, status: 'fail', detail, remediation });
          }
        }

        console.log(
          json
            ? toJson(
                report,
                hasActiveLeadSession,
                checks,
                workspace,
                daemonRunning,
                socketPath,
                health,
                environment,
              )
            : renderText(
                report,
                checks,
                workspace,
                daemonRunning,
                socketPath,
                health,
                environment,
                hasActiveLeadSession,
                monitorsThatMayNeverFire(report, staticWarnings),
              ),
        );

        if (checks.some((check) => check.status === 'fail')) {
          process.exitCode = 1;
        }
      } catch (error) {
        const message =
          error instanceof DaemonUnsupportedRequestError
            ? new UnconfirmedWorkspaceScopeError().message
            : error instanceof Error
              ? error.message
              : String(error);
        reportDoctorError(message);
      }
    },
  );
