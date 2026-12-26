/**
 * Own daemon lifecycle commands and continuous runtime coordination. Tick output
 * must distinguish healthy silence from failed observations or rejected config
 * so an operator can act on a paused monitor.
 */
import { noteIfMonitoringDisabled } from '../enable-notice.js';
import path from 'node:path';
import { Command, Option } from 'commander';
import type {
  ChildProcessHandle,
  RuntimeStatus,
  RuntimeTickResult,
  WatchHandle,
} from '@agentmonitors/core';
import {
  CommandProcessJournal,
  isChildUnreaped,
  sendVerifiedSignal,
  shellArg,
} from '@agentmonitors/core';
import { createRuntime } from '../runtime.js';
import { DaemonFilesystem } from '../daemon-filesystem.js';
import { CodexDelivery, codexControlSocketPath } from '../codex-delivery.js';
import { reportError } from '../output.js';
import {
  collectIntegerOption,
  type IntegerOptionInput,
  MAX_TIMER_DELAY_MS,
  parseIntegerOptions,
} from '../integer-option.js';
import {
  callDaemon,
  createDaemonServer,
  DaemonConnectionError,
  daemonAvailable,
  resolveSocketPath,
  waitForDaemonAvailable,
  type DaemonStatusResult,
  type LastTickReport,
} from '../daemon-ipc.js';
import {
  daemonStatusClient,
  daemonTickClient,
  doctorReportClient,
} from '../runtime-client.js';
import {
  shouldReap,
  BOOT_GRACE_MS,
  describeIdleReap,
} from '../reap-decision.js';
import { describePollLimits } from '../effective-cadence.js';
import {
  describePreEnableDaemon,
  findPreEnableDaemon,
  sharesDatabase,
} from '../pre-enable-daemon.js';
import { ChannelReapLease } from '../channel-reap-lease.js';
import {
  initializeTransportRegistry,
  readTransportHeartbeatsResult,
  resolveChannelHeartbeatBindings,
  type ReadTransportHeartbeatsResult,
} from '../transport-heartbeat.js';
import { resolveManualDaemonSocketPath } from '../manual-daemon.js';
import { resolveWorkspaceDbPath } from '../workspace-db-path.js';
import { resolvePathIdentity, workspacePaths } from '../workspace-paths.js';
import { spawnDetachedDaemon, type SpawnedDaemon } from '../detached-spawn.js';
import {
  describeServedWorkspace,
  servesWorkspace,
} from '../served-workspace.js';
import {
  findWorkspaceRoot,
  resolveObservationTarget,
} from '../workspace-resolution.js';

const DEFAULT_REAP_AFTER_MS = 5 * 60 * 1000;
/** Push readiness and host lifecycle polling are independent of source observation cadence. */
const CODEX_POLL_MS = 3000;

/**
 * `daemon status` reads either the live daemon's own `status` response
 * (which carries `pid`/`reapAfterMs` — issue #389 review findings 1/4) or,
 * when nothing is running, an in-process `RuntimeStatus` read straight from
 * the store, which has no OS process or reap window to report. A real type
 * guard (rather than an inline `'pid' in status` check) is needed here
 * because `RuntimeStatus` is a non-sealed interface — TS otherwise narrows
 * the property's type to `unknown` instead of eliminating the branch.
 */
function isLiveDaemonStatus(
  status: RuntimeStatus | DaemonStatusResult,
): status is DaemonStatusResult &
  Required<Pick<DaemonStatusResult, 'pid' | 'reapAfterMs'>> {
  return 'pid' in status && 'reapAfterMs' in status;
}

/**
 * How long `daemon run --detach` waits for the backgrounded daemon to bind its
 * socket before giving up and pointing the user at the log (issue #389 P1).
 * Generous enough for a cold Node start on a loaded machine; a genuine bind
 * failure (stale socket, permissions) surfaces in the log either way.
 */
const DETACH_READY_TIMEOUT_MS = 15_000;
const DETACH_READY_POLL_MS = 150;

/** Outcome of {@link waitForDetachedDaemonReady}. */
export type DetachReadyOutcome =
  | { ready: true }
  | { ready: false; spawnError?: Error };

/**
 * Wait for the just-spawned detached daemon to answer on its socket, racing
 * the readiness poll against the child's own `error` event (issue #389
 * review finding 2). Without the race, a synchronous spawn failure (bad
 * `execPath`, `ENOENT`) would only surface after the FULL readiness timeout
 * elapsed, and the resulting message would point at a log file the daemon
 * never got the chance to write — `spawnError` lets the caller fail fast and
 * report the real cause instead.
 *
 * Exported for unit testing: a fake {@link SpawnedDaemon} whose `spawnError`
 * resolves immediately proves the fail-fast race deterministically, without
 * waiting out a real readiness timeout or needing an actual OS-level spawn
 * failure.
 */
export async function waitForDetachedDaemonReady(
  socketPath: string,
  timeoutMs: number,
  pollMs: number,
  spawned: SpawnedDaemon,
): Promise<DetachReadyOutcome> {
  let sawError: Error | undefined;
  const errorSignal = spawned.spawnError.then((error) => {
    sawError = error;
    return false as const;
  });
  const ready = await Promise.race([
    waitForDaemonAvailable(socketPath, timeoutMs, pollMs),
    errorSignal,
  ]);
  if (ready) return { ready: true };
  return sawError ? { ready: false, spawnError: sawError } : { ready: false };
}

/** How long to wait for a SIGTERM'd detach child to exit before escalating. */
const DETACH_TERMINATE_GRACE_MS = 3_000;
const DETACH_TERMINATE_POLL_MS = 50;
/** What the cleanup signal is for, in user terms (008 §5 abstention reports). */
const DETACH_CLEANUP_ACTION =
  'cleanup of the background daemon this command started';

/**
 * Terminate the child THIS command spawned and wait until it is actually gone,
 * for every `--detach` outcome we report as a failure (round-2 review finding
 * 3611470928).
 *
 * Reporting failure while leaving the process running is the worst of both
 * worlds: the user is told the daemon did not start, yet an unowned daemon
 * keeps serving — indefinitely under `--reap-after-ms 0` — and the retry the
 * error message suggests then collides with the daemon this very invocation
 * orphaned. Terminating makes the failure report true.
 *
 * Only ever call this with the handle of the child WE spawned. A daemon proven
 * to be serving under a different pid belongs to someone else (a concurrent
 * lazy boot) and must never be signalled; that case still terminates our own
 * losing child, which is ours to clean up.
 *
 * Every signal is identity-verified (008 §5): it is sent through the spawned
 * child's own handle, and only while Node still holds that child unreaped. A
 * child that has already exited is never signalled by pid — by then the OS may
 * have given the pid to unrelated work — and counts as gone.
 *
 * SIGTERM first so the daemon's own handler can close its socket cleanly, then
 * escalate to SIGKILL if it has not exited within the grace window — otherwise
 * a wedged child would still hold the socket after we claimed it was gone.
 * Returns whether the process is confirmed gone.
 *
 * Exported for unit testing: a real, disposable child process proves the
 * terminate-and-confirm contract deterministically, with no daemon needed.
 */
export async function terminateSpawnedDetachedDaemon(
  child: ChildProcessHandle | undefined,
  graceMs: number = DETACH_TERMINATE_GRACE_MS,
  pollMs: number = DETACH_TERMINATE_POLL_MS,
): Promise<boolean> {
  if (child === undefined || !isChildUnreaped(child)) return true;
  const target = { kind: 'spawned-process', handle: child } as const;
  const options = { action: DETACH_CLEANUP_ACTION };
  await sendVerifiedSignal(target, 'SIGTERM', options);
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isChildUnreaped(child)) return true;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  await sendVerifiedSignal(target, 'SIGKILL', options);
  // Give the OS a moment to reap, then report the truth either way.
  const reapDeadline = Date.now() + Math.max(pollMs, 500);
  while (isChildUnreaped(child) && Date.now() < reapDeadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return !isChildUnreaped(child);
}

/**
 * Describe the result of {@link terminateSpawnedDetachedDaemon} for inclusion
 * in a `--detach` failure report (round-4 review 3611539482).
 *
 * Every non-success `--detach` outcome awaits cleanup, but merely awaiting it
 * and discarding the result would leave the report unable to say whether
 * cleanup actually worked — silently identical wording whether the process is
 * confirmed gone or still alive. Returns `''` when there was no pid to clean
 * up in the first place (nothing to report), otherwise a sentence stating
 * success or, on failure, an explicit WARNING telling the caller to check
 * before retrying.
 *
 * Shared by both non-success `--detach` branches (ready-timeout/spawn-error
 * and unproven-identity) so the wording — and its unit coverage — cannot
 * drift between them.
 */
export function describeSpawnedCleanupOutcome(
  pid: number | undefined,
  pidNote: string,
  terminated: boolean,
): string {
  if (pid === undefined) return '';
  return terminated
    ? ` The process we spawned${pidNote} has been terminated.`
    : ` WARNING: the process we spawned${pidNote} could not be terminated and may still be running — check it before retrying.`;
}

/** Outcome of {@link waitForDetachIdentityProof}. */
export interface DetachIdentityProbe {
  servingPid: number | undefined;
  servingReapAfterMs: number | undefined;
  statusError: Error | undefined;
}

/**
 * Retry `daemon status` until it proves who is serving the socket, or the
 * readiness deadline passes (round-2 review finding 3611413813) — a single
 * best-effort call right after `daemonAvailable` succeeds is exactly the fail
 * -open gap the finding names: a transient error there must not be read as
 * "identity confirmed", it must be retried within the SAME window
 * `--detach` already promises the user (`DETACH_READY_TIMEOUT_MS`), since
 * the daemon that only just bound its socket may still be a moment away from
 * being able to answer `status` too.
 */
export async function waitForDetachIdentityProof(
  socketPath: string,
  deadline: number,
  pollMs: number,
): Promise<DetachIdentityProbe> {
  let lastError: Error | undefined;
  for (;;) {
    try {
      const status = await daemonStatusClient(socketPath);
      return {
        servingPid: status.pid,
        servingReapAfterMs: status.reapAfterMs,
        statusError: undefined,
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (Date.now() >= deadline) {
        return {
          servingPid: undefined,
          servingReapAfterMs: undefined,
          statusError: lastError,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

/**
 * Pure decision for issue #389 review finding 1: given the pid our own
 * `--detach` child was spawned with and whatever `status` was able to learn
 * about the pid actually answering the socket now, decide whether the daemon
 * we spawned is confirmed to be the one serving it. Three outcomes:
 *
 * 1. Both pids are known and match — the ordinary case. Returns `undefined`.
 * 2. Both pids are known and differ — a concurrent lazy-boot elsewhere
 *    (`session start`'s check-then-spawn has no cross-process pre-spawn
 *    lock; only the bind-time lock serializes) won the startup race: our own
 *    child lost the bind and already exited, and a DIFFERENT daemon is the
 *    one actually serving this socket. Returns the race-loss message.
 * 3. Either pid could not be determined (the caller could not reach `status`
 *    within the readiness deadline, or the OS never gave us our own child's
 *    pid) — identity is UNPROVEN. This fails CLOSED (round-2 review finding
 *    3611413813): reporting success here would recreate the exact false
 *    "confirmed" report this whole check exists to close, just moved one
 *    layer down from "reachable" to "reachable, allegedly ours". Returns a
 *    message that states the uncertainty honestly rather than asserting
 *    success.
 *
 * Extracted as a pure function so the race-detection logic itself has
 * deterministic unit coverage — reproducing the actual OS-level startup race
 * on demand in an integration test is inherently timing-dependent.
 */
export function describeDetachIdentityIssue(input: {
  spawnedPid: number | undefined;
  servingPid: number | undefined;
  servingReapAfterMs: number | undefined;
  requestedReapAfterMs: number;
  socketPath: string;
  statusError: Error | undefined;
}): string | undefined {
  if (input.spawnedPid !== undefined && input.servingPid !== undefined) {
    if (input.servingPid === input.spawnedPid) return undefined;
    const reapDescription =
      input.servingReapAfterMs === undefined
        ? 'unknown'
        : input.servingReapAfterMs === 0
          ? 'disabled'
          : `stops after ${String(Math.round(input.servingReapAfterMs / 1000))}s idle`;
    return (
      `Another daemon is already serving ${input.socketPath} (pid ${String(input.servingPid)}) — ` +
      `the --detach child we spawned (pid ${String(input.spawnedPid)}) lost the startup race and exited. ` +
      `That daemon's own reap setting applies (${reapDescription}), not the ` +
      `--reap-after-ms ${String(input.requestedReapAfterMs)} this command requested. Run ` +
      '`agentmonitors daemon stop` and retry if you need the settings you requested.'
    );
  }
  // Identity is unproven: something answers the socket (daemonAvailable
  // already confirmed that), but we could not confirm it is the pid we
  // spawned. Report the uncertainty explicitly rather than the child's pid
  // as a "confirmed" success.
  const spawnedNote =
    input.spawnedPid === undefined
      ? 'the spawned process (no pid was reported for it)'
      : `the spawned process (pid ${String(input.spawnedPid)})`;
  const causeNote =
    input.statusError !== undefined
      ? ` \`daemon status\` kept failing (${input.statusError.message}) while waiting.`
      : ' `daemon status` never reported a pid to compare against.';
  return (
    `Could not confirm ${spawnedNote} is the one now serving ${input.socketPath}.${causeNote} ` +
    'It has NOT been reported as started. Run `agentmonitors daemon status` to see what, if ' +
    'anything, is actually serving this socket, then `agentmonitors daemon stop` before retrying ' +
    'if a stray process needs clearing first.'
  );
}

/**
 * Append per-monitor errored lines to a tick summary so a non-zero errored
 * count is visible without a verbose flag (issue #117). Returns the summary
 * unchanged when nothing errored, so the genuine no-change case stays clean.
 */
function appendErroredLines(
  summary: string,
  errored: RuntimeTickResult['erroredObservations'],
): string {
  if (errored.length === 0) return summary;
  const lines = errored.map((e) => `  ${e.monitorId}: ${e.message}`);
  return [summary, ...lines].join('\n');
}

/**
 * Append a skipped-monitors suffix to a tick summary so a second `daemon once`
 * run within a monitor's next-due window is never mistaken for "no monitors
 * found" (issue #152). Returns the summary unchanged when nothing was skipped.
 *
 * Cadence skips report their count and soonest next-due time so
 * an author immediately knows how long to wait, e.g.:
 *   `(2 not yet due — next due in 28s)`
 *
 * Source-config skips instead name the monitor and validation diagnostic;
 * correcting config, rather than waiting, is required to resume observation.
 * The cadence wording "not yet due" is accurate for both
 * interval-based monitors (file-fingerprint, api-poll) and schedule monitors
 * whose cron window has not opened, avoiding "interval not elapsed" language
 * that would be misleading for cron-driven sources.
 */
function appendSkippedSuffix(
  summary: string,
  skipped: RuntimeTickResult['skippedMonitors'],
  now: Date,
): string {
  const notDue = skipped.filter((entry) => entry.nextDueAt !== undefined);
  if (notDue.length > 0) {
    const soonestMs = Math.min(
      ...notDue.map((entry) => entry.nextDueAt.getTime() - now.getTime()),
    );
    const soonestSec = Math.max(0, Math.ceil(soonestMs / 1000));
    summary += ` (${String(notDue.length)} not yet due — next due in ${String(soonestSec)}s)`;
  }
  // Invalid config needs author action, not a fictitious next-due countdown.
  // Include the complete shared diagnostic even when this tick emitted nothing.
  for (const entry of skipped) {
    if (entry.waitingForCron) {
      summary += `\n  ${entry.monitorId}: waiting for a matching cron minute`;
    } else if (entry.validationError !== undefined) {
      summary += `\n  ${entry.monitorId}: skipped — ${entry.validationError}`;
    }
  }
  return summary;
}

/** Keep what a finished tick could not run, for `daemon status`. */
function describeTick(result: RuntimeTickResult): LastTickReport {
  return {
    completedAt: new Date().toISOString(),
    // Cadence waits are healthy; only monitors that cannot run count.
    skipped: result.skippedMonitors.flatMap((entry) =>
      entry.validationError === undefined
        ? []
        : [{ monitorId: entry.monitorId, reason: entry.validationError }],
    ),
    errored: result.erroredObservations.map(({ monitorId, message }) => ({
      monitorId,
      message,
    })),
  };
}

/** Longest reason or message `daemon status` prints per monitor in text. */
const STATUS_DETAIL_LIMIT = 120;

/**
 * One line of bounded length. The middle is elided because a diagnostic names
 * the problem at its start and often the cause or position at its end.
 */
function statusDetail(text: string): string {
  const chars = Array.from(text.replace(/\s*\n\s*/g, ' '));
  if (chars.length <= STATUS_DETAIL_LIMIT) return chars.join('');
  const head = Math.ceil((STATUS_DETAIL_LIMIT - 1) / 2);
  const tail = STATUS_DETAIL_LIMIT - 1 - head;
  return `${chars.slice(0, head).join('')}…${chars.slice(-tail).join('')}`;
}

/** The `daemon status` text line, or nothing when the last tick was clean. */
function lastTickLine(report: LastTickReport): string | undefined {
  const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ');
  if (report.failure !== undefined) {
    return `Last tick: failed (${oneLine(report.failure)})`;
  }
  const parts: string[] = [];
  const count = (n: number) => `${String(n)} monitor${n === 1 ? '' : 's'}`;
  if (report.skipped.length > 0) {
    const details = report.skipped
      .map((entry) => `${entry.monitorId}: ${statusDetail(entry.reason)}`)
      .join('; ');
    parts.push(`${count(report.skipped.length)} skipped (${details})`);
  }
  if (report.errored.length > 0) {
    const details = report.errored
      .map((entry) => `${entry.monitorId}: ${statusDetail(entry.message)}`)
      .join('; ');
    parts.push(`${count(report.errored.length)} errored (${details})`);
  }
  return parts.length > 0 ? `Last tick: ${parts.join(', ')}` : undefined;
}

/**
 * Exported for unit testing (issue #398): a test spies on
 * `AgentMonitorRuntime.prototype.listSessions` to force a transient error out
 * of the idle-reaping block and asserts the loop survives it, mirroring the
 * existing tick-error-continues behavior. Not part of the CLI's public API.
 */
export async function runLoop(
  monitorsDir: string,
  workspacePath: string,
  pollMs: number,
  socketPath: string,
  reapAfterMs: number,
  dbPath: string,
): Promise<void> {
  const journal = CommandProcessJournal.open(dbPath, workspacePath);
  try {
    await journal.sweep();
    await runOwnedLoop(
      monitorsDir,
      workspacePath,
      pollMs,
      socketPath,
      reapAfterMs,
      dbPath,
      journal,
    );
  } finally {
    journal.close();
  }
}

/** Admit observations and IPC only after old command lives have been reconciled. */
async function runOwnedLoop(
  monitorsDir: string,
  workspacePath: string,
  pollMs: number,
  socketPath: string,
  reapAfterMs: number,
  dbPath: string,
  journal: CommandProcessJournal,
): Promise<void> {
  // The daemon reads the registry for idle leases, so it initializes owned legacy directories before scanning.
  initializeTransportRegistry();
  // Source cancellation is independent of the tick await: shutdown must end
  // in-flight command groups before the observation can hold the loop open.
  const shutdown = new AbortController();
  const filesystem = new DaemonFilesystem();
  const runtime = createRuntime(
    dbPath,
    journal,
    shutdown.signal,
    workspacePath,
    filesystem,
    filesystem,
  );
  // Capture the opened database's identity at startup. Later reports must
  // describe this connection even if workspace state or a path alias changes.
  const openedDbPath =
    dbPath === ':memory:' ? dbPath : resolvePathIdentity(dbPath);
  let stopping = false;
  let wakeLoop: (() => void) | undefined;
  const codex = new CodexDelivery(runtime, {
    workspacePath,
    daemonSocketPath: socketPath,
    controlSocketPath: codexControlSocketPath(),
  });
  // The first stop request names why the daemon exits (issue #808): an idle
  // reap, a signal or an IPC stop must never end the log without a reason.
  let stopReason: string | undefined;
  const stop = (reason: string) => {
    if (stopReason === undefined) {
      stopReason = reason;
      console.log(
        `AgentMon daemon stopping at ${new Date().toISOString()}: ${reason}.`,
      );
    }
    stopping = true;
    filesystem.close();
    shutdown.abort();
    void codex.close().catch(() => {
      console.error('AgentMon could not stop Codex delivery cleanly.');
    });
    wakeLoop?.();
  };
  let lastTick: LastTickReport | undefined;
  const server = createDaemonServer({
    lastTick: () => lastTick,
    runtime,
    dbPath: openedDbPath,
    socketPath,
    reapAfterMs,
    observationLoop: { monitorsDir, workspacePath, pollMs },
    codexDeliveryStatus: (session) => codex.status(session),
    onStop: () => {
      stop('stop requested over IPC (daemon stop)');
    },
  });
  const isStoppingRequested = () => stopping;

  let idleSince: number | null = null;
  let hasSeenSession = false;
  const channelLease = new ChannelReapLease();

  const checkIdle = async () => {
    // Idle reaping: stop the daemon when no active sessions have been open
    // for this workspace continuously for the required idle window.
    // Uses shouldReap() which applies a boot-grace period to prevent the
    // reaper from firing before `session start` finishes registration.
    //
    // hasSeenSession is also set if any dormant session exists — this handles
    // the case where a session is registered and closed between tick intervals
    // (tick only observes the closed/dormant state but must not apply the
    // boot-grace period as if no session was ever registered).
    //
    // Wrapped in its own try/catch (issue #398): a transient error here
    // (e.g. a brief schema-visibility gap on `listSessions()`) must be
    // logged and skipped, not left to escape the loop and kill the daemon
    // the way the protected tick above already handles its own errors.
    try {
      // A live channel-transport heartbeat for this workspace suppresses
      // reaping (issue #435 Option A). Only the CHANNEL transport: it is the
      // long-lived process that pushes into an idle agent and fires no hooks
      // to keep the daemon alive. The hook transport is short-lived and
      // self-healing (a fresh process per prompt), and its heartbeat's 24h
      // "wired-up" TTL would wrongly pin the daemon for a day after a session
      // ended — so a hook heartbeat must NOT count here.
      //
      // Stale channel evidence grants only a bounded grace period; it cannot
      // keep a daemon alive indefinitely after the channel has gone away.
      //
      // Observe channel evidence even while sessions are active, so its
      // grace survives a record disappearing before the session goes idle.
      // With reaping disabled, no evidence can affect daemon lifetime.
      const heartbeatScan =
        reapAfterMs > 0
          ? readTransportHeartbeatsResult({ captureWriteIds: true })
          : undefined;
      const bindingMayProtect =
        heartbeatScan && !heartbeatScan.readFailed
          ? await resolveChannelHeartbeatBindings(
              heartbeatScan.records,
              { workspacePath, socketPath },
              (records, binding) =>
                filesystem.matchChannelAliases(records, binding),
            )
          : undefined;
      if (isStoppingRequested()) return;
      const workspaceSessions = runtime
        .listSessions()
        .filter((s) => s.workspacePath === workspacePath);
      const openCount = workspaceSessions.filter(
        (s) => s.status === 'active',
      ).length;
      const anySession = workspaceSessions.length > 0;
      const now = performance.now();
      const wallTime = new Date();
      const candidateNames = heartbeatScan?.records.flatMap((record) =>
        record.registryWrite && bindingMayProtect?.(record, wallTime)
          ? [record.registryWrite.name]
          : [],
      );
      // Binding resolution can outlast a refresh or removal of a candidate.
      const refreshedScan = candidateNames?.length
        ? readTransportHeartbeatsResult({
            captureWriteIds: true,
            onlyNames: candidateNames,
          })
        : undefined;
      // A registry-directory read failure (transient EMFILE/EACCES, etc.)
      // must NOT be treated as "no channel attached": that is exactly the
      // #435 failure this lease exists to prevent — a live channel simply
      // wasn't observable this tick, not proven absent. Fail closed by
      // treating a read failure the same as an attached channel for THIS
      // tick only: it suppresses idle accumulation via `shouldReap`'s
      // existing `channelAttached` branch without asserting a session was
      // ever seen, and the very next tick re-scans from scratch, so a
      // genuinely absent channel resumes normal reaping as soon as reads
      // succeed again.
      // The daemon READS the registry to decide, but never reaps it: GC is a
      // write-path responsibility (006 §12.2) — a lapsed record is removed
      // only when a transport re-registers, so `doctor` keeps reporting the
      // failure until a later write. A stale channel record may extend the
      // bounded grace and also preserves evidence for the health surface.
      const decide = (scan: ReadTransportHeartbeatsResult | undefined) => {
        const channelAttached =
          heartbeatScan !== undefined &&
          (heartbeatScan.readFailed ||
            scan?.readFailed === true ||
            channelLease.observe(
              scan?.records.filter((record) =>
                bindingMayProtect?.(record, wallTime),
              ) ?? [],
              wallTime,
              now,
            ));
        return shouldReap({
          openCount,
          channelAttached,
          channelProtectedUntil: channelLease.protectedUntil,
          hasSeenSession: hasSeenSession || anySession,
          idleSince,
          now,
          reapAfterMs,
          bootGraceMs: BOOT_GRACE_MS,
        });
      };
      let decision = decide(refreshedScan);
      if (decision.reap) {
        // A new or rebound channel may have written outside the candidate
        // set. Check the registry again without starting another lookup wait.
        decision = decide(
          readTransportHeartbeatsResult({ captureWriteIds: true }),
        );
      }
      idleSince = decision.nextIdleSince;
      hasSeenSession = decision.nextHasSeenSession;
      if (decision.reap) {
        stop(describeIdleReap(reapAfterMs, hasSeenSession));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`AgentMon reaping check failed: ${message}`);
    }
  };
  let checkingIdle = false;
  const pollIdle = () => {
    if (stopping || checkingIdle) return;
    checkingIdle = true;
    void checkIdle().finally(() => {
      checkingIdle = false;
    });
  };

  const onSigint = () => {
    stop('received SIGINT');
  };
  const onSigterm = () => {
    stop('received SIGTERM');
  };
  const pollCodex = () => {
    if (!stopping)
      void codex.poll().catch(() => {
        console.error('AgentMon could not poll Codex delivery.');
      });
  };
  let codexTimer: NodeJS.Timeout | undefined;
  let watchHandle: WatchHandle | undefined;
  let listening = false;
  try {
    await server.listen();
    listening = true;
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    console.log(`AgentMon daemon listening on ${socketPath}`);
    codexTimer = setInterval(pollCodex, CODEX_POLL_MS);
    codexTimer.unref();
    pollCodex();

    // Start continuous watchers for any watch-capable sources (G5). Watched
    // monitors are driven by their watcher; the tick loop below skips them. New
    // monitors added after startup are picked up on the next daemon restart.
    try {
      watchHandle = await runtime.watchMonitors(monitorsDir, workspacePath, {
        onError: (monitorId, error) => {
          console.error(
            `AgentMon watcher for "${monitorId}" failed: ${error.message}`,
          );
        },
      });
      if (watchHandle.monitorIds.length > 0) {
        console.log(
          `Watching ${String(watchHandle.monitorIds.length)} monitor(s) continuously: ${watchHandle.monitorIds.join(', ')}.`,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`AgentMon watch setup failed: ${message}`);
    }

    // Rejections already logged, so a file left broken is not repeated on every
    // poll. `daemon status` still reports it from `lastTick`.
    let loggedRejections = new Set<string>();
    let cadenceChecked = false;
    while (!isStoppingRequested()) {
      try {
        const result = await runtime.tick(monitorsDir, workspacePath);
        lastTick = describeTick(result);
        // Say once, with the start output, which intervals the poll limits.
        if (
          !cadenceChecked &&
          // A file that cannot run has no cadence to report yet.
          (result.evaluatedMonitors.length > 0 ||
            result.skippedMonitors.some(
              (entry) => entry.validationError === undefined,
            ))
        ) {
          cadenceChecked = true;
          try {
            const report = await runtime.doctorReport({
              monitorsDir,
              workspacePath,
              pollMs,
            });
            for (const warning of describePollLimits(report, reapAfterMs))
              console.log(warning);
          } catch (error) {
            // The tick itself succeeded, so do not report it as failed.
            const message =
              error instanceof Error ? error.message : String(error);
            console.error(`AgentMon interval check failed: ${message}`);
          }
        }
        // Log events, observation failures, and validation skips: a silent
        // `emitted 0` must not hide a broken source or rejected config
        // (issue #117). A clean no-change tick still logs nothing.
        const rejections = new Set<string>();
        const toLog = result.skippedMonitors.filter((entry) => {
          if (entry.validationError === undefined) return true;
          const key = JSON.stringify([entry.monitorId, entry.validationError]);
          rejections.add(key);
          return !loggedRejections.has(key);
        });
        loggedRejections = rejections;
        if (
          result.emittedEventIds.length > 0 ||
          result.erroredObservations.length > 0 ||
          toLog.some((entry) => entry.validationError !== undefined)
        ) {
          const summary = appendErroredLines(
            `Emitted ${String(result.emittedEventIds.length)} event(s) from ${String(result.evaluatedMonitors.length)} monitor(s)${
              result.erroredObservations.length > 0
                ? `, ${String(result.erroredObservations.length)} errored:`
                : '.'
            }`,
            result.erroredObservations,
          );
          console.log(appendSkippedSuffix(summary, toLog, new Date()));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`AgentMon runtime tick failed: ${message}`);
        lastTick = {
          completedAt: new Date().toISOString(),
          failure: message,
          skipped: [],
          errored: [],
        };
      }

      // Binding lookups can outlast the poll interval. One idle check can
      // run alongside observation without delaying any subsequent tick.
      pollIdle();

      if (isStoppingRequested()) break;
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          wakeLoop = undefined;
          resolve();
        }, pollMs);
        wakeLoop = () => {
          clearTimeout(timeout);
          wakeLoop = undefined;
          resolve();
        };
      });
    }
  } finally {
    stopping = true;
    filesystem.close();
    shutdown.abort();
    clearInterval(codexTimer);
    try {
      await codex.close();
    } finally {
      try {
        if (watchHandle) await watchHandle.stop();
      } finally {
        try {
          if (listening) await server.close();
          if (listening)
            console.log(
              `AgentMon daemon stopped at ${new Date().toISOString()}: ${stopReason ?? 'run loop ended'}.`,
            );
        } finally {
          process.off('SIGINT', onSigint);
          process.off('SIGTERM', onSigterm);
        }
      }
    }
  }
}

/** Nothing listens: the socket is absent, or left over from a dead daemon. */
function isNoDaemon(error: unknown): boolean {
  return (
    error instanceof DaemonConnectionError &&
    !error.requestSent &&
    /\b(ENOENT|ECONNREFUSED)\b/.test(error.message)
  );
}

export const daemonCommand = new Command('daemon').description(
  'Run or inspect the AgentMon runtime loop',
);

daemonCommand
  .command('once')
  .description('Run one runtime observation cycle')
  .argument(
    '[monitorsDir]',
    'Directory containing MONITOR.md files (default: .claude/monitors)',
  )
  .option(
    '--workspace <path>',
    'Workspace path for session projection (defaults to the enclosing project of the current directory)',
  )
  .addOption(
    new Option('--format <format>', 'Output format')
      .choices(['text', 'json'])
      .default('text'),
  )
  .option(
    '--force',
    'Evaluate every monitor even if it is not yet due, and release held debounce batches now (for testing)',
  )
  .action(
    async (
      monitorsDirArg: string | undefined,
      options: { workspace?: string; format: string; force?: boolean },
    ) => {
      try {
        const now = new Date();
        // Resolve to an absolute, normalized path the SAME way `doctor` and
        // `session open` do (issue #335), so an unresolved relative value
        // cannot silently diverge from what those commands compute.
        const { workspace, monitorsDir } = resolveObservationTarget(
          monitorsDirArg,
          options.workspace,
        );
        // Resolve the SAME per-workspace db `doctor`/`session open` assume
        // (issue #335): an enabled workspace gets its isolated db, not the
        // bare global default, so a directly-invoked `daemon once` agrees
        // with every other workspace-aware command.
        const dbPath = resolveWorkspaceDbPath(workspace);
        // `--force` (issue #801) bypasses the not-due check and releases held
        // debounce batches, so a quick demo sees its event on this tick.
        const result = await daemonTickClient(monitorsDir, workspace, dbPath, {
          force: options.force === true,
        });
        noteIfMonitoringDisabled(workspace);
        if (options.format === 'json') {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        // Surface a non-zero errored count without a verbose flag so an author
        // can tell a broken source from a genuine no-change (issue #117). The
        // clean case ends with a period and no extra lines (don't cry wolf).
        const erroredCount = result.erroredObservations.length;
        const base = `Evaluated ${String(result.evaluatedMonitors.length)} monitor(s), emitted ${String(result.emittedEventIds.length)} event(s)${
          erroredCount > 0 ? `, ${String(erroredCount)} errored:` : '.'
        }`;
        // Append skipped-monitors context to the summary line first (issue #152),
        // then append per-monitor errored lines. This ensures the skipped suffix
        // stays on the summary rather than the last errored line.
        const withSkipped = appendSkippedSuffix(
          base,
          result.skippedMonitors,
          now,
        );
        console.log(
          appendErroredLines(withSkipped, result.erroredObservations),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        reportError(message, options.format === 'json');
      }
    },
  );

daemonCommand
  .command('run')
  .description('Run the runtime loop continuously')
  .argument(
    '[monitorsDir]',
    'Directory containing MONITOR.md files (default: .claude/monitors)',
  )
  .option(
    '--workspace <path>',
    'Workspace path for session projection (defaults to the enclosing project of the current directory)',
  )
  .option(
    '--poll-ms <ms>',
    'Polling interval in milliseconds',
    collectIntegerOption,
    '30000',
  )
  .option('--socket <path>', 'Unix domain socket path for the daemon')
  .option(
    '--reap-after-ms <ms>',
    'Stop the daemon after this many ms of idle (no active sessions). Set 0 to disable.',
    collectIntegerOption,
    String(DEFAULT_REAP_AFTER_MS),
  )
  .option(
    '--detach',
    'Run the daemon in the background and return, printing its pid, socket, and log path. ' +
      'Combine with --reap-after-ms 0 for a daemon that outlives every session.',
  )
  .option(
    '--log <path>',
    'With --detach, append the daemon output here (default: daemon.log in the workspace data dir)',
  )
  .addHelpText(
    'after',
    `
Foreground vs background:
  Without --detach the daemon runs in the foreground and occupies the terminal
  until Ctrl-C or \`agentmonitors daemon stop\`.
  With --detach it is backgrounded, survives the terminal that started it, and
  the command returns once the daemon answers on its socket.

  A daemon that must stay up while no agent session is open (e.g. so a monitor
  can alert an idle agent) needs the reaper disabled as well:
      agentmonitors daemon run --detach --reap-after-ms 0
`,
  )
  .action(
    async (
      monitorsDirArg: string | undefined,
      options: {
        workspace?: string;
        pollMs: IntegerOptionInput;
        socket?: string;
        reapAfterMs: IntegerOptionInput;
        detach?: boolean;
        log?: string;
      },
    ) => {
      // Admit both timer values before resolving state or contacting a daemon.
      // Zero is meaningful only for idle reaping; timer overflow must never
      // turn the observation cadence into Node's 1 ms fallback.
      const timers = parseIntegerOptions({
        pollMs: {
          flag: '--poll-ms',
          raw: options.pollMs,
          min: 1,
          max: MAX_TIMER_DELAY_MS,
        },
        reapAfterMs: {
          flag: '--reap-after-ms',
          raw: options.reapAfterMs,
          min: 0,
          max: MAX_TIMER_DELAY_MS,
        },
      });
      if (!timers.ok) {
        reportError(timers.message, false);
        return;
      }
      const { pollMs, reapAfterMs } = timers.values;
      // Resolve to an absolute, normalized path the SAME way `doctor` and
      // `session open` do (issue #335), so an unresolved relative value
      // cannot silently diverge from what those commands compute.
      let target: { workspace: string; monitorsDir: string };
      try {
        target = resolveObservationTarget(monitorsDirArg, options.workspace);
      } catch (error) {
        reportError(
          error instanceof Error ? error.message : String(error),
          false,
        );
        return;
      }
      const { workspace, monitorsDir } = target;
      // Resolve db + socket the SAME per-workspace-aware way manual daemon
      // commands (`session open`, `doctor`, ...) already do (issue #335): an
      // enabled workspace with no persisted socket yet (e.g. the very first
      // `daemon run` for this project, exactly as the Getting Started guide
      // instructs) binds to its derived per-workspace socket/db rather than
      // the bare global default, so every command diagnosing "this
      // workspace's daemon" — including a directly-invoked one — agrees.
      // `resolveManualDaemonSocketPath` already threads the explicit-socket
      // over-limit warning (issue #337) through its own `explicitSocket`
      // branch, so no separate `{ explicit }` option is needed here.
      const socketPath = resolveSocketPath(
        resolveManualDaemonSocketPath(options.socket, workspace) ??
          options.socket,
      );
      const dbPath = resolveWorkspaceDbPath(workspace);
      if (await daemonAvailable(socketPath)) {
        reportError(
          `AgentMon daemon is already running at ${socketPath}.`,
          false,
        );
        return;
      }
      const stray = await findPreEnableDaemon(workspace, socketPath);
      if (stray && sharesDatabase(stray, dbPath)) {
        // Two daemons ticking one database is split-brain (002 §10.3).
        reportError(
          `${describePreEnableDaemon(stray)}\nNot starting: that daemon already has this database open (${dbPath}).`,
          false,
        );
        return;
      }
      if (stray) console.error(describePreEnableDaemon(stray));
      // Background mode (issue #389 P1): `init` tells manual users to "start
      // the daemon yourself: agentmonitors daemon run", which then occupies
      // their terminal — leaving them to discover `& disown` plus their own
      // log redirection. `--detach` re-invokes this same command WITHOUT
      // `--detach` in a detached child (reusing the exact spawn path a
      // hook-driven boot takes), waits until that child actually answers on
      // the socket, and reports where to find it. Every resolved value —
      // monitors dir, workspace, socket, db, poll interval, and the reap
      // window (including `--reap-after-ms 0`, the persistent-daemon
      // combination) — is passed through explicitly, so the backgrounded
      // daemon is the same daemon the foreground run would have been.
      if (options.detach === true) {
        // Whether `--log` was left unset (the default, Agent-Monitors-owned
        // workspace-data-dir location) or explicitly pointed elsewhere — this
        // flows into `spawnDetachedDaemon`/`openLogFd` so a MISSING custom
        // parent directory is created plainly rather than tightened to
        // `0700`, and a pre-existing custom parent is never chmod'd at all
        // (round-5 review 3611604829): a user-chosen `--log` path is not
        // necessarily ours to lock down.
        const optionsLog = options.log;
        const logPathIsDefault = optionsLog === undefined;
        const logPath = logPathIsDefault
          ? path.join(workspacePaths(workspace).dir, 'daemon.log')
          : path.resolve(optionsLog);
        // Opening the log touches the filesystem (mkdir/chmod/open), so a
        // permission error or an unwritable `--log` path must surface as the
        // CLI's normal one-line error + non-zero exit, never a raw stack
        // trace. The daemon's own `--workspace`/db failures already do.
        let spawned: SpawnedDaemon;
        try {
          spawned = spawnDetachedDaemon({
            monitorsDir,
            workspacePath: workspace,
            socket: socketPath,
            db: dbPath,
            pollMs,
            reapAfterMs,
            logPath,
            logPathIsDefault,
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          reportError(
            `Could not start the detached daemon (log: ${logPath}): ${message}`,
            false,
          );
          return;
        }
        const pid = spawned.pid;
        const pidNote = pid !== undefined ? ` (pid ${String(pid)})` : '';
        const detachStartedAt = Date.now();
        const outcome = await waitForDetachedDaemonReady(
          socketPath,
          DETACH_READY_TIMEOUT_MS,
          DETACH_READY_POLL_MS,
          spawned,
        );
        if (!outcome.ready) {
          // The child never became reachable — it must not be left running
          // unmanaged (issue #389 review finding 2): a slow bind past the
          // timeout would otherwise leave a live background daemon the user
          // was told failed, and a subsequent retry would then hit "already
          // running" against it.
          const terminated = await terminateSpawnedDetachedDaemon(
            spawned.child,
          );
          // Thread the cleanup result into the report the same way the
          // identity-unproven branch below does: the caller needs to know
          // whether it is actually safe to retry, not just that we tried
          // (round-4 review 3611539482 — awaiting-and-discarding this result
          // left the message unable to state whether cleanup succeeded).
          const cleanupNote = describeSpawnedCleanupOutcome(
            pid,
            pidNote,
            terminated,
          );
          if (outcome.spawnError) {
            // The OS never actually started the process (e.g. ENOENT/EACCES) —
            // pointing at the log here would be pointing at nothing; it was
            // never written. Report the real cause instead.
            reportError(
              `Failed to spawn the detached daemon${pidNote}: ${outcome.spawnError.message}${cleanupNote}`,
              false,
            );
          } else {
            reportError(
              `Detached daemon${pidNote} did not answer on ${socketPath} within ${String(
                Math.round(DETACH_READY_TIMEOUT_MS / 1000),
              )}s.${cleanupNote} See ${logPath} for why.`,
              false,
            );
          }
          return;
        }
        // Something now answers on the socket — but concurrent lazy-boot
        // (`session start`'s check-then-spawn has no cross-process pre-spawn
        // lock; only the bind-time lock serializes) means our spawned child
        // may have LOST the bind race and already exited, while a DIFFERENT
        // daemon (e.g. one the SessionStart hook just booted) is the one
        // actually answering. Verify identity via the pid `status` reports
        // (issue #389 review finding 1), retrying within the SAME readiness
        // deadline this command already promised, rather than a single
        // best-effort call that fails open on the first hiccup (round-2
        // review finding 3611413813).
        const identityDeadline = detachStartedAt + DETACH_READY_TIMEOUT_MS;
        const { servingPid, servingReapAfterMs, statusError } =
          await waitForDetachIdentityProof(
            socketPath,
            identityDeadline,
            DETACH_READY_POLL_MS,
          );
        const identityMessage = describeDetachIdentityIssue({
          spawnedPid: pid,
          servingPid,
          servingReapAfterMs,
          requestedReapAfterMs: reapAfterMs,
          socketPath,
          statusError,
        });
        if (identityMessage !== undefined) {
          // We are about to tell the user this did NOT start, so our child
          // must not be left running (round-2 review finding 3611470928).
          // Only OUR pid is signalled: when `servingPid` proves a different
          // daemon owns the socket, that one is untouched — the process we
          // terminate is the losing child we ourselves spawned.
          const terminated = await terminateSpawnedDetachedDaemon(
            spawned.child,
          );
          const cleanupNote = describeSpawnedCleanupOutcome(
            pid,
            pidNote,
            terminated,
          );
          reportError(`${identityMessage}${cleanupNote}`, false);
          return;
        }
        console.log('AgentMon daemon started in the background.');
        if (pid !== undefined) console.log(`  pid:    ${String(pid)}`);
        console.log(`  socket: ${socketPath}`);
        console.log(`  log:    ${logPath}`);
        console.log(
          reapAfterMs === 0
            ? '  reaping disabled — it runs until `agentmonitors daemon stop`.'
            : `  stops after ${String(Math.round(reapAfterMs / 1000))}s with no active session; use --reap-after-ms 0 to keep it up.`,
        );
        // The child logs these too; the person starting it reads this terminal.
        try {
          const report = await doctorReportClient(
            { monitorsDir, workspacePath: workspace },
            socketPath,
          );
          for (const warning of describePollLimits(report, reapAfterMs))
            console.log(warning);
        } catch {
          // The daemon is up; `doctor` reports the same limits.
        }
        return;
      }
      if (options.log !== undefined) {
        // `--log` only makes sense with `--detach` — the foreground path
        // already inherits the terminal's own stdout/stderr, so Commander
        // silently accepting `--log` here would leave a user who typed it
        // (expecting a diagnostic file during an incident) with an empty log
        // and no idea why (issue #389 review finding 3 — the same
        // "silently ignored flag" papercut class this PR exists to close).
        reportError(
          '--log only applies with --detach (the foreground daemon already writes to this terminal).',
          false,
        );
        return;
      }
      // Mirror the `status`/`stop`/`once` siblings: a failure inside the loop
      // (bind error, watch setup, tick crash that escapes) must print a clean
      // error and set a non-zero exit code, not surface as an unhandled
      // rejection now that the CLI drives actions with `parseAsync`.
      try {
        await runLoop(
          monitorsDir,
          workspace,
          pollMs,
          socketPath,
          reapAfterMs,
          dbPath,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        reportError(message, false);
      }
    },
  );

daemonCommand
  .command('status')
  .description('Show runtime status from the local database')
  .option('--socket <path>', 'Unix domain socket path for the daemon')
  .addOption(
    new Option('--format <format>', 'Output format')
      .choices(['text', 'json'])
      .default('text'),
  )
  .action(async (options: { socket?: string; format: string }) => {
    try {
      // Resolve the SAME per-workspace-aware socket (and, for the in-process
      // fallback, db) that `doctor`/`session open`/`session list` already do
      // (issue #335) — otherwise `daemon status` silently pings the bare
      // global default and reports "not running" for a daemon every other
      // workspace-aware command can already see. Resolved once and reused for
      // every downstream call (`daemonAvailable`, `daemonStatusClient`, the
      // payload) so an over-limit explicit `--socket` (issue #337, threaded
      // through `resolveManualDaemonSocketPath`'s own `explicitSocket`
      // branch) is only substituted/warned about a single time.
      const socketPath = resolveSocketPath(
        resolveManualDaemonSocketPath(options.socket) ?? options.socket,
      );
      const current = path.resolve(
        process.env['CLAUDE_PROJECT_DIR'] ?? findWorkspaceRoot(),
      );
      const running = await daemonAvailable(socketPath);
      const status = running
        ? await daemonStatusClient(socketPath)
        : createRuntime(
            resolveWorkspaceDbPath(current),
            undefined,
            undefined,
            current,
          ).status();
      const served = isLiveDaemonStatus(status)
        ? servesWorkspace(status.workspacePath, current)
        : undefined;
      const stray = await findPreEnableDaemon(current, socketPath);
      const payload = {
        running,
        socketPath,
        ...status,
        currentWorkspacePath: current,
        ...(served === undefined ? {} : { servesCurrentWorkspace: served }),
        ...(stray ? { preEnableDaemon: stray } : {}),
      };
      if (options.format === 'json') {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      console.log(`Daemon running: ${running ? 'yes' : 'no'}`);
      console.log(`Socket: ${payload.socketPath}`);
      // pid/reapAfterMs only exist on the live-daemon response (issue #389
      // review findings 1/4) — the in-process fallback used when nothing is
      // running has no OS process or reap window of its own to report.
      if (isLiveDaemonStatus(status)) {
        console.log(describeServedWorkspace(status.workspacePath, current));
        console.log(`Pid: ${String(status.pid)}`);
        console.log(`Sessions: ${String(status.sessions)}`);
        console.log(`Active sessions: ${String(status.activeSessions)}`);
        console.log(`Suspended sessions: ${String(status.suspendedSessions)}`);
        console.log(`Dormant sessions: ${String(status.dormantSessions)}`);
        console.log(`Events: ${String(status.events)}`);
        console.log(
          status.reapAfterMs === 0
            ? 'Reaping: disabled'
            : `Reaping: stops after ${String(Math.round(status.reapAfterMs / 1000))}s idle`,
        );
        const line = status.lastTick && lastTickLine(status.lastTick);
        if (line) console.log(line);
      } else {
        console.log(`Sessions: ${String(status.sessions)}`);
        console.log(`Active sessions: ${String(status.activeSessions)}`);
        console.log(`Suspended sessions: ${String(status.suspendedSessions)}`);
        console.log(`Dormant sessions: ${String(status.dormantSessions)}`);
        console.log(`Events: ${String(status.events)}`);
      }
      if (stray) console.log(describePreEnableDaemon(stray));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reportError(message, options.format === 'json');
    }
  });

daemonCommand
  .command('stop')
  .description('Ask the local AgentMon daemon to stop')
  .option('--socket <path>', 'Unix domain socket path for the daemon')
  .action(async (options: { socket?: string }) => {
    try {
      // Same per-workspace-aware socket resolution as `daemon status`/`doctor`
      // (issue #335), so `daemon stop` reaches the daemon those commands see.
      // An explicit over-limit `--socket` still warns exactly once (issue
      // #337), via `resolveManualDaemonSocketPath`'s own `explicitSocket`
      // branch.
      const socketPath = resolveSocketPath(
        resolveManualDaemonSocketPath(options.socket),
      );
      // Ask first: a stopping daemon can no longer say what it serves. A failed
      // lookup must not keep the daemon from being stopped.
      const status = await daemonStatusClient(socketPath).catch(
        () => undefined,
      );
      const current = path.resolve(
        process.env['CLAUDE_PROJECT_DIR'] ?? findWorkspaceRoot(),
      );
      // Unenabled directories share a daemon. Only `--socket` says the caller
      // means that daemon whatever it serves.
      if (
        !options.socket &&
        status?.workspacePath !== undefined &&
        !servesWorkspace(status.workspacePath, current)
      ) {
        reportError(
          `Not stopping the daemon: it serves ${status.workspacePath}, not this workspace (${current}). To stop it anyway, run \`agentmonitors daemon stop --socket ${shellArg(socketPath)}\`.`,
          false,
        );
        return;
      }
      let stopped = true;
      try {
        await callDaemon('stop', {}, { socketPath });
      } catch (error) {
        if (!isNoDaemon(error)) throw error;
        stopped = false;
      }
      // An explicit `--socket` names one daemon; say nothing about others.
      const stray =
        options.socket === undefined
          ? await findPreEnableDaemon(current, socketPath)
          : undefined;
      if (stopped) {
        console.log('AgentMon daemon stopping.');
        console.log(describeServedWorkspace(status?.workspacePath, current));
      }
      // Another daemon is still up, so say which socket had none.
      else if (stray) console.log(`No daemon running at ${socketPath}.`);
      else console.log('No daemon running.');
      if (!stray) return;
      console.log(describePreEnableDaemon(stray));
      // A daemon for this workspace is still up, so "stopped" is not true.
      if (!stopped) process.exitCode = 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reportError(message, false);
    }
  });
