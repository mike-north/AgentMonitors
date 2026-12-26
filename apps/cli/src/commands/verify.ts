import path from 'node:path';
import os from 'node:os';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { Command, Option } from 'commander';
import {
  claudeCodeAdapter,
  isChildUnreaped,
  resolveMonitorCadence,
  resolveMonitorCadenceForSource,
  scanMonitors,
  sendVerifiedSignal,
  SourceRegistry,
  type AgentSessionRecord,
  type MonitorDefinition,
  type MonitorEventRecord,
  type Urgency,
} from '@agentmonitors/core';
import { reportError } from '../output.js';
import {
  collectIntegerOption,
  type IntegerOptionInput,
  MAX_TIMER_DELAY_MS,
  parseIntegerOptions,
} from '../integer-option.js';
import { registerCoreSources } from '../sources.js';
import {
  watchTargetWarning,
  ZERO_MATCH_GLOB_WARNING,
} from '../monitor-check.js';
import { cliEntry } from '../detached-spawn.js';
import { spawnDetachedDaemon } from '../detached-spawn.js';
import {
  callDaemon,
  daemonAvailable,
  DaemonConnectionError,
  DaemonUnsupportedRequestError,
  resolveSocketPath,
  waitForDaemonAvailable,
} from '../daemon-ipc.js';
import { readLocalState } from '../local-state.js';
import { resolveManualDaemonSocketPath } from '../manual-daemon.js';
import { resolveWorkspaceDbPath } from '../workspace-db-path.js';
import {
  closeSessionClient,
  listEventsClient,
  listObservationHistoryClient,
  openSessionClient,
  registerVerifyArtifactClient,
  requestVerifyArtifactCleanupClient,
  retractObjectEventsClient,
  suppressObjectEventsClient,
} from '../runtime-client.js';
import { reserveRenderAndCommitHookDelivery } from './hook.js';
import {
  computeVerifyBudget,
  deliveryLifecycleForUrgency,
  withVerifyBudgetFloor,
  type VerifyBudget,
  type VerifyObservationTiming,
  isLiteralGlob,
} from '../verify-budget.js';
import {
  isLegacyScratchPath,
  resolveTriggerTarget,
} from '../verify-trigger-path.js';
import {
  createObserveWindow,
  resolveObserveDeadline,
  resolveObserveVerdict,
} from '../verify-observe.js';
import {
  renderVerifyJson,
  renderVerifyText,
  type Stage,
  type StageName,
  type VerifyChannelRoute,
  type VerifyResult,
  zeroMatchGlobWarning,
} from '../verify-report.js';
import {
  isHeartbeatStale,
  readTransportHeartbeatsResult,
} from '../transport-heartbeat.js';
import { channelRouteOf } from '../transport-health.js';
import { findWorkspaceRoot } from '../workspace-resolution.js';

/**
 * Append the failure stage for a mid-run daemon crash. It names the stage that
 * was actually *in flight* when the daemon died — not the last COMPLETED stage.
 * Reading the last completed stage (a prior `stages[stages.length - 1]`) blamed
 * the wrong phase and duplicated that phase's name in the report; this takes the
 * tracked in-flight stage instead.
 */
export function appendDaemonCrashStage(
  stages: Stage[],
  inFlightStage: StageName,
): void {
  stages.push({ name: inFlightStage, status: 'fail', detail: 'daemon exited' });
}

/**
 * How verify erases the events a trigger produced against a PERSISTENT
 * (`--use-workspace-daemon`) daemon after proving delivery — the two mechanisms
 * have deliberately non-overlapping safe domains (issue #418):
 *
 * - `'owned-artifact'`: the `objectKey` is a synthetic scratch path
 *   (basename `<prefix>agentmonitors-verify-<token><suffix>`) that no real
 *   monitored file ever shares. Verify registers durable, exact ownership of it BEFORE creating the
 *   file (issue #562); after the proof it requests cleanup, which retracts the
 *   create now and keeps every later observation of that exact key, fresh or
 *   held, out of later sessions with no expiry — WITHOUT verify blocking a poll
 *   interval (issue #414). Against a daemon that predates ownership, verify
 *   falls back to the finite by-key tombstone. Safe precisely because the key
 *   is synthetic: a by-key filter can never eat a real event.
 * - `'retract-by-id'`: the `objectKey` is a REAL watched path verify created (a
 *   literal single-file glob whose file was absent). A by-key sweep here WOULD
 *   eat a later genuine event at that same path, so verify instead waits for its
 *   own create+delete to materialize and retracts ONLY those exact event ids
 *   (issue #407). Costs a poll interval, but only for this rare literal case.
 * - `'none'`: verify edited pre-existing user content (restored on revert) or the
 *   run is manual — the events reference real content and are never erased.
 */
type TriggerCleanup = 'owned-artifact' | 'retract-by-id' | 'none';

/** A trigger verify performs (and reverts) to produce a real observable change. */
interface Trigger {
  /** Human description shown on the `trigger` stage. */
  describe: string;
  /** Perform the change (synchronous). */
  fire: () => void;
  /** Restore/clean up. Idempotent — safe to call from `finally` and signals. */
  revert: () => void;
  /**
   * The file-fingerprint `objectKey` (an absolute path) this trigger acts on —
   * the key its create/delete events carry. Used by the `--use-workspace-daemon`
   * cleanup to erase those events after the run (issues #407/#414).
   */
  objectKey: string;
  /** Which post-delivery cleanup mechanism this trigger's events require. */
  cleanup: TriggerCleanup;
}

const PROGRESS_INTERVAL_MS = 2_500;
const POLL_INTERVAL_MS = 300;
const BOOT_TIMEOUT_MS = 15_000;
/**
 * How long the crash-safety teardown (and the tombstone→retract version-skew
 * fallback) waits for a literal-created file's deletion event to materialize
 * before retracting whatever exists (issue #407/#418). Short: the delete follows
 * verify's own `revert` within a poll interval, and teardown must not hang exit.
 */
const TEARDOWN_RETRACT_WAIT_MS = 3_000;

/** Emit a progress line to stderr so `--format json` stdout stays a single clean doc. */
function progress(message: string): void {
  process.stderr.write(`[verify] ${message}\n`);
}

/** Normalise a `watch` glob field (accepts string | string[]). */
function watchPatterns(
  monitor: MonitorDefinition,
  field: 'globs' | 'ignore',
): string[] {
  const raw = (monitor.frontmatter.watch as Record<string, unknown>)[field];
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw))
    return raw.filter((g): g is string => typeof g === 'string');
  return [];
}

/** Resolve the base directory globs are relative to (`watch.cwd` or the workspace). */
function watchBaseDir(monitor: MonitorDefinition, workspace: string): string {
  const raw = (monitor.frontmatter.watch as Record<string, unknown>)['cwd'];
  if (typeof raw === 'string' && raw.length > 0)
    return path.resolve(workspace, raw);
  return workspace;
}

/** The file the auto-trigger will act on, resolved before anything is booted. */
type AutoTarget =
  | { kind: 'scratch'; path: string }
  | { kind: 'literal'; path: string };

/**
 * Choose the auto-trigger's file and check it against the monitor's globs and
 * ignore list (issue #839). `error` says why verify cannot make a change the
 * monitor would observe.
 */
function resolveAutoTarget(
  monitor: MonitorDefinition,
  workspace: string,
  token: string,
): AutoTarget | { kind: 'error'; detail: string; message: string } {
  const fallback =
    "Re-run with --trigger-cmd '<shell>' to have verify run a command that makes the change, or --manual to make it yourself.";
  const globs = watchPatterns(monitor, 'globs');
  if (globs.length === 0) {
    return {
      kind: 'error',
      detail: 'no watch.globs to auto-trigger',
      message: `cannot auto-trigger this monitor (no usable watch.globs). ${fallback}`,
    };
  }
  const target = resolveTriggerTarget(
    globs,
    watchPatterns(monitor, 'ignore'),
    watchBaseDir(monitor, workspace),
    token,
  );
  if (!target) {
    // With any pattern in the list only the patterns are tried, so name those:
    // a literal entry beside them may well match an existing file.
    const patterns = globs.filter((glob) => !isLiteralGlob(glob));
    const reason =
      patterns.length === 0
        ? `verify found no file it could write that matches watch.globs (${globs.join(', ')}) without being excluded by watch.ignore.`
        : `verify could derive no scratch file name from the pattern globs (${patterns.join(', ')}) that matches without being excluded by watch.ignore. It does not edit literal-path entries when the list has patterns.`;
    return {
      kind: 'error',
      detail: 'no file path matches watch.globs and watch.ignore',
      message: `cannot auto-trigger this monitor: ${reason} ${fallback}`,
    };
  }
  return target;
}

/** What verify will do to the filesystem, stated before it does it (issue #839). */
function describeAutoTarget(target: AutoTarget): string {
  if (target.kind === 'scratch')
    return `will write and then remove a scratch file: ${target.path}`;
  return existsSync(target.path)
    ? `will edit the watched file and then restore it: ${target.path}`
    : `will create and then remove the watched file: ${target.path}`;
}

const TRIGGER_CONTENT = (token: string): string =>
  `AgentMon verify trigger ${token}\ngenerated to prove end-to-end delivery\n`;

/**
 * Remove `from` and its parents up to and including `outermost`, stopping at the
 * first one that is not empty (or is already gone): `rmdirSync` never takes
 * anyone else's files with it.
 */
function removeEmptyDirs(from: string, outermost: string): void {
  const stop = path.resolve(outermost);
  let dir = path.resolve(from);
  for (;;) {
    // Never climb above `outermost`, even if `from` is not beneath it.
    const below = path.relative(stop, dir);
    if (below.startsWith('..') || path.isAbsolute(below)) return;
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
    if (dir === stop) return;
    dir = path.dirname(dir);
  }
}

/**
 * Build the auto-trigger for a file-fingerprint monitor from the target that
 * {@link resolveAutoTarget} chose:
 * 1. A **scratch file** matching a pattern glob (zero mutation of any existing
 *    file — safest). Created on `fire`, deleted on `revert`.
 * 2. For a literal single-file glob, the watched file itself: created if absent
 *    (deleted on revert), or briefly edited and **restored to its original
 *    bytes** on revert if it already exists — the issue's explicit fallback
 *    ("a real content edit … and reverts it"). Original bytes are captured up
 *    front so a crash mid-run restores cleanly via the signal handlers.
 */
function buildAutoTrigger(
  autoTarget: AutoTarget,
  workspace: string,
  token: string,
): Trigger {
  const target = autoTarget.path;
  if (autoTarget.kind === 'scratch') {
    let created = false;
    // The outermost directory `fire` had to create for the scratch file.
    let createdDir: string | undefined;
    return {
      objectKey: target,
      // A synthetic scratch file — its name carries
      // `agentmonitors-verify-<token>`, which no real monitored file shares — so
      // verify owns it durably and its exact key is filtered once cleanup takes
      // effect (issues #414, #562).
      cleanup: 'owned-artifact',
      describe: `wrote scratch file ${path.relative(workspace, target) || target}`,
      fire: () => {
        // The glob's static directory prefix normally already exists; create it
        // defensively so a pattern like `logs/*.txt` in a fresh tree doesn't
        // ENOENT. `revert` removes whatever this created (issue #852).
        createdDir = mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, TRIGGER_CONTENT(token), 'utf-8');
        created = true;
      },
      revert: () => {
        if (created && existsSync(target)) rmSync(target, { force: true });
        created = false;
        if (createdDir !== undefined) {
          removeEmptyDirs(path.dirname(target), createdDir);
          createdDir = undefined;
        }
      },
    };
  }

  // Only literal globs remain: use the watched file itself.
  const existed = existsSync(target);
  const original = existed ? readFileSync(target) : null;
  let mutated = false;
  return {
    objectKey: target,
    // The `objectKey` here is the REAL watched path (a literal single-file glob).
    // If verify created it (absent before), its create+delete are pure artifacts —
    // but a durable by-key tombstone at a real path would eat a later genuine event
    // there, so we retract by the exact observed ids instead (issue #418). If the
    // file pre-existed, verify only edits and restores it: real user content, never
    // erased.
    cleanup: existed ? 'none' : 'retract-by-id',
    describe: existed
      ? `edited watched file ${path.relative(workspace, target) || target} (restored on exit)`
      : `created watched file ${path.relative(workspace, target) || target}`,
    fire: () => {
      const next =
        original !== null
          ? Buffer.concat([
              original,
              Buffer.from(`\n<!-- agentmonitors verify ${token} -->\n`),
            ])
          : Buffer.from(TRIGGER_CONTENT(token));
      writeFileSync(target, next);
      mutated = true;
    },
    revert: () => {
      if (!mutated) return;
      if (original !== null) {
        writeFileSync(target, original);
      } else if (existsSync(target)) {
        rmSync(target, { force: true });
      }
      mutated = false;
    },
  };
}

/**
 * Raised when a `--trigger-cmd` shell command fails to run to completion —
 * a non-zero exit, a spawn failure, or a timeout. Distinct from `no-change`
 * (the command ran but nothing the monitor watches changed) — this is a
 * broken trigger command, reported as a `setup` failure so the operator
 * fixes the command, not the monitor.
 */
class TriggerCommandFailed extends Error {
  constructor(
    readonly command: string,
    readonly cause: unknown,
    message: string,
  ) {
    super(message);
    this.name = 'TriggerCommandFailed';
  }

  /** A `--trigger-cmd` that exited non-zero or otherwise failed to spawn. */
  static forError(command: string, cause: unknown): TriggerCommandFailed {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return new TriggerCommandFailed(
      command,
      cause,
      `--trigger-cmd failed: ${detail}`,
    );
  }

  /** A `--trigger-cmd` that was killed for exceeding its `timeoutMs` budget. */
  static forTimeout(
    command: string,
    cause: unknown,
    timeoutMs: number,
  ): TriggerCommandFailed {
    return new TriggerCommandFailed(
      command,
      cause,
      `--trigger-cmd timed out after ${String(timeoutMs)}ms`,
    );
  }
}

/** `true` when `error` is a Node `execSync` error raised because the child was killed for exceeding its `timeout` option (`error.code === 'ETIMEDOUT'`). */
function isExecTimeout(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ETIMEDOUT'
  );
}

/**
 * Build the **decoupled trigger** for `--trigger-cmd`: `verify` itself runs the
 * given shell command (after baseline) to cause the change the monitor should
 * observe. This makes a non-auto-triggerable source (`command-poll`, `api-poll`,
 * `schedule`, `incoming-changes`) verifiable in ONE self-contained,
 * non-interactive invocation — the call-and-return agent harness that can't
 * interleave a second command during a blocking `--manual` wait (issue #413).
 *
 * The command runs through a shell (`execSync`, so the OS default shell —
 * `/bin/sh -c` on POSIX) with `cwd` = the workspace, so a pattern like
 * `touch new-file.txt` lands where the monitor watches. Its effects are **not
 * reverted**: unlike the fabricated file-fingerprint scratch file, an
 * arbitrary shell command has no known inverse, so cleanup (if any) is the
 * operator's own — pick a command whose residue is acceptable. A non-zero
 * exit throws `TriggerCommandFailed`. `timeoutMs` bounds how long the command
 * may run: without it, a never-exiting command (e.g. a stuck server, a typo'd
 * `sleep` with no end) would hang `verify` forever, before any of its other
 * budgets ever get a chance to apply — the command is killed with `SIGKILL`
 * and the timeout is reported as a `TriggerCommandFailed`, not left to hang.
 */
function buildCommandTrigger(
  command: string,
  workspace: string,
  timeoutMs: number,
): Trigger {
  return {
    // A `--trigger-cmd` run's effects are real changes the operator's own
    // command caused — not a verify-fabricated scratch object. `cleanup: 'none'`
    // keeps it out of the `--use-workspace-daemon` cleanup path entirely (issues
    // #407/#414): its events reference genuine changes and must never be erased,
    // and it never trips the scratch-events teardown. Because it is never
    // cleaned up, `objectKey` is unused for this mode (the command may touch
    // anything, so there is no single file-fingerprint key to record).
    objectKey: '',
    cleanup: 'none',
    describe: `ran trigger command: ${command}`,
    fire: () => {
      try {
        execSync(command, {
          cwd: workspace,
          stdio: ['ignore', 'ignore', 'pipe'],
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
        });
      } catch (error) {
        if (isExecTimeout(error)) {
          throw TriggerCommandFailed.forTimeout(command, error, timeoutMs);
        }
        throw TriggerCommandFailed.forError(command, error);
      }
    },
    // No-op: an arbitrary shell command's effects are the operator's to undo.
    revert: () => {
      /* intentionally empty */
    },
  };
}

/**
 * The trailing guidance appended to a `budget-exceeded` observe FAIL, tailored
 * to how the change was (or wasn't) triggered. The `manual` variant is the
 * important one (issue #413): it names the decoupled `--trigger-cmd` mode and
 * the background-and-interleave workaround, because a call-and-return agent
 * harness (one shell command per tool call) can't make the change during the
 * blocking, stdin-less `--manual` wait, and a bare "did you make a change?"
 * gives it nowhere to go.
 */
function budgetExceededHint(mode: TriggerMode): string {
  switch (mode) {
    case 'manual':
      return (
        '`--manual` blocks and does NOT read stdin, so a call-and-return agent ' +
        "(one shell command per step) can't make the change while it waits. " +
        "Re-run with `--trigger-cmd '<shell>'` to have verify make the change " +
        'itself in one self-contained command, or background the `--manual` run ' +
        'and make the change in a separate step (see the getting-started docs).'
      );
    case 'command':
      return (
        'The --trigger-cmd ran but the change was not observed in time — ' +
        'increase --timeout-ms if the interval is long, or check the monitor ' +
        'with `agentmonitors monitor explain`.'
      );
    case 'auto':
      return (
        'Increase --timeout-ms if the interval is long, or check the monitor ' +
        'with `agentmonitors monitor explain`.'
      );
  }
}

interface IsolatedDaemon {
  socketPath: string;
  /** Isolated-mode child; undefined for a reused/detached workspace daemon. */
  child?: ChildProcess;
  tempDir?: string;
  /** True once the supervised child has exited. */
  exited: () => boolean;
  /** Captured stderr from the supervised child (empty for reused daemons). */
  capturedStderr: () => string;
  /** Tear down anything this run created (kills an isolated child, removes tempdir). */
  teardown: () => Promise<void>;
}

/**
 * Boot an **isolated** daemon (temp db + socket) as a supervised child process
 * so verify can (a) fully tear it down and (b) observe a crash with the
 * daemon's own stderr (issue #398). Reaping is disabled (`--reap-after-ms 0`)
 * so it cannot self-reap mid-run.
 */
async function bootIsolatedDaemon(
  monitorsDir: string,
  workspace: string,
): Promise<IsolatedDaemon> {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'agentmon-verify-'));
  const db = path.join(tempDir, 'verify.db');
  const socketPath = resolveSocketPath(path.join(tempDir, 'd.sock'));

  const child = spawn(
    process.execPath,
    [
      cliEntry(),
      'daemon',
      'run',
      monitorsDir,
      '--workspace',
      workspace,
      '--socket',
      socketPath,
      '--poll-ms',
      '250',
      '--reap-after-ms',
      '0',
    ],
    {
      cwd: workspace,
      env: {
        ...process.env,
        AGENTMONITORS_DB: db,
        AGENTMONITORS_SOCKET: socketPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  let exited = false;
  child.stdout.setEncoding('utf-8');
  child.stderr.setEncoding('utf-8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.on('exit', () => {
    exited = true;
  });

  // Teardown signals go through the identity gate (008 §5): they are sent via
  // this child's own handle, and only while Node still holds it unreaped.
  const cleanupTarget = { kind: 'spawned-process', handle: child } as const;
  const cleanupOptions = {
    action: 'teardown of the isolated daemon verify started',
  };
  const teardown = async (): Promise<void> => {
    if (!exited && isChildUnreaped(child)) {
      await sendVerifiedSignal(cleanupTarget, 'SIGTERM', cleanupOptions);
      await new Promise<void>((resolve) => {
        if (!isChildUnreaped(child)) {
          resolve();
          return;
        }
        child.once('exit', () => {
          resolve();
        });
        // Backstop: don't hang teardown if the child ignores SIGTERM.
        void delay(3_000).then(async () => {
          await sendVerifiedSignal(cleanupTarget, 'SIGKILL', cleanupOptions);
          resolve();
        });
      });
    }
    if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  };

  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    // A crash during boot sets a non-null exit code (an uncaught error exits
    // 1); we never signal-kill the child here, so `exitCode !== null` is a
    // reliable "the daemon died" check the flow analyzer can also see.
    if (child.exitCode !== null) {
      await teardown();
      throw new DaemonDied(child.exitCode, stderr || stdout, 'boot');
    }
    if (
      existsSync(socketPath) &&
      stdout.includes('AgentMon daemon listening')
    ) {
      return {
        socketPath,
        child,
        tempDir,
        exited: () => exited,
        capturedStderr: () => stderr,
        teardown,
      };
    }
    await delay(POLL_INTERVAL_MS);
  }
  await teardown();
  throw new DaemonDied(
    child.exitCode,
    stderr ||
      `daemon did not report listening within ${String(BOOT_TIMEOUT_MS)}ms`,
    'boot',
  );
}

/**
 * Reuse the workspace daemon (booting a detached one that outlives verify if
 * needed) so a subsequent `agentmonitors doctor` reflects the real delivery
 * (`--use-workspace-daemon`). Crash detection here is availability-based only —
 * verify does not own the process, so it has no captured stderr.
 */
async function useWorkspaceDaemon(
  monitorsDir: string,
  workspace: string,
): Promise<IsolatedDaemon> {
  const state = readLocalState(workspace);
  const socketPath = resolveSocketPath(
    resolveManualDaemonSocketPath(undefined, workspace) ?? undefined,
  );
  const db = resolveWorkspaceDbPath(workspace, state);
  if (!(await daemonAvailable(socketPath))) {
    spawnDetachedDaemon({
      monitorsDir,
      workspacePath: workspace,
      socket: socketPath,
      db,
      pollMs: 1_000,
    });
    // Shared with `daemon run --detach` and `session start`'s lazy boot
    // (issue #389 review finding 7).
    if (
      !(await waitForDaemonAvailable(
        socketPath,
        BOOT_TIMEOUT_MS,
        POLL_INTERVAL_MS,
      ))
    ) {
      throw new DaemonDied(null, 'workspace daemon failed to start', 'boot');
    }
  }
  return {
    socketPath,
    exited: () => false,
    capturedStderr: () => '',
    teardown: async () => {
      /* leave the workspace daemon running so `doctor` stays green */
    },
  };
}

class DaemonDied extends Error {
  constructor(
    readonly code: number | null,
    readonly daemonStderr: string,
    readonly phase: 'boot' | 'run',
  ) {
    super(
      `Daemon exited (code ${code === null ? 'null' : String(code)}) during ${phase}`,
    );
    this.name = 'DaemonDied';
  }
}

class VerifySetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VerifySetupError';
  }
}

async function workspaceVerifyTiming(
  socketPath: string,
  monitorId: string,
  workspacePath: string,
): Promise<VerifyObservationTiming | null> {
  try {
    return await callDaemon(
      'verify.timing',
      { monitorId, workspacePath },
      { socketPath },
    );
  } catch (error) {
    if (
      error instanceof DaemonUnsupportedRequestError ||
      error instanceof DaemonConnectionError
    ) {
      return null;
    }
    throw error;
  }
}

function requireVerifyBudget(
  monitor: MonitorDefinition,
  timing: VerifyObservationTiming,
  overrideMs: number | undefined,
): VerifyBudget {
  const budget = computeVerifyBudget(monitor, timing, overrideMs);
  if (!budget) {
    throw new VerifySetupError(
      'Cron monitors require --timeout-ms. Allow time for a matching window in each of the baseline and detection phases.',
    );
  }
  return budget;
}

/** Poll until `predicate` returns a non-null value or the deadline passes; abort on daemon exit. */
async function pollUntil<T>(
  deadline: number,
  daemon: IsolatedDaemon,
  predicate: () => Promise<T | null>,
  onProgress?: () => void,
): Promise<T | null> {
  let lastProgress = 0;
  while (Date.now() < deadline) {
    if (daemon.exited()) {
      throw new DaemonDied(
        daemon.child?.exitCode ?? null,
        daemon.capturedStderr(),
        'run',
      );
    }
    const value = await predicate();
    if (value !== null) return value;
    if (onProgress && Date.now() - lastProgress >= PROGRESS_INTERVAL_MS) {
      onProgress();
      lastProgress = Date.now();
    }
    await delay(POLL_INTERVAL_MS);
  }
  return null;
}

/** `work`, or a rejection once `ms` elapses first. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => {
            reject(new Error('timed out'));
          },
          Math.max(0, ms),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the target monitor: an explicit id, or the sole monitor when the
 * workspace has exactly one. Ambiguity (0 or >1 with no id) is a setup error
 * naming the choices.
 */
async function resolveMonitor(
  monitorsDir: string,
  monitorId: string | undefined,
): Promise<MonitorDefinition> {
  const scan = await scanMonitors(monitorsDir);
  const monitors = scan.monitors.map((m) => m.monitor);
  if (monitors.length === 0) {
    throw new VerifySetupError(
      `No monitors found under ${monitorsDir}. Scaffold one with \`agentmonitors init <name>\`.`,
    );
  }
  if (monitorId) {
    const match = monitors.find((m) => m.id === monitorId);
    if (!match) {
      throw new VerifySetupError(
        `Monitor "${monitorId}" not found under ${monitorsDir}. Available: ${monitors.map((m) => m.id).join(', ')}.`,
      );
    }
    return match;
  }
  const [firstMonitor] = monitors;
  if (monitors.length === 1 && firstMonitor) return firstMonitor;
  throw new VerifySetupError(
    `Multiple monitors found; specify which to verify: ${monitors.map((m) => m.id).join(', ')}.`,
  );
}

/**
 * How `verify` produces the observable change:
 * - `auto` — fabricate one (file-fingerprint scratch file / edit).
 * - `command` — run the operator's `--trigger-cmd` shell command.
 * - `manual` — block and wait for the operator to make the change out-of-band.
 */
type TriggerMode = 'auto' | 'command' | 'manual';

interface RunOptions {
  /** Called once the trigger has made its change. */
  onTriggered: () => void;
  monitor: MonitorDefinition;
  workspace: string;
  daemon: IsolatedDaemon;
  budget: VerifyBudget;
  detectCapMs: number;
  /**
   * True when an explicit `--timeout-ms` caps the post-trigger phases.
   * Only derived budgets may extend the observe window for the no-change
   * discriminator (issue #442 round 19).
   */
  timeoutOverridden: boolean;
  manual: boolean;
  /**
   * When true the run targets the persistent workspace daemon (which outlives
   * verify), so verify must retract the events its own scratch file generated —
   * otherwise its teardown deletion surfaces to a later session (issue #407). In
   * the default isolated mode the daemon + db are torn down, so no retraction is
   * needed.
   */
  useWorkspaceDaemon: boolean;
  /** The `--trigger-cmd` shell command, when the decoupled mode is used. */
  triggerCmd?: string | undefined;
  /** This run's identity; the scratch file name carries it. */
  token: string;
  /** The auto-trigger's file; undefined for `--manual` and `--trigger-cmd`. */
  autoTarget?: AutoTarget | undefined;
}

/** The core orchestration once a monitor is resolved and a daemon is reachable. */
async function runVerification(opts: RunOptions): Promise<VerifyResult> {
  const { monitor, workspace, daemon, budget, detectCapMs, manual } = opts;
  const { useWorkspaceDaemon, triggerCmd, timeoutOverridden } = opts;
  const { token, autoTarget, onTriggered } = opts;
  const mode: TriggerMode = manual
    ? 'manual'
    : triggerCmd !== undefined
      ? 'command'
      : 'auto';
  const startedAt = Date.now();
  const stages: Stage[] = [];
  let session: AgentSessionRecord | undefined;
  let trigger: Trigger | null = null;
  // #852: which of verify's session directories exist already, so teardown
  // removes only what this run created.
  const hookStateRoot = path.join(workspace, '.agentmonitors');
  const hookStateParents = [
    path.join(hookStateRoot, 'sessions'),
    hookStateRoot,
  ].filter((dir) => !existsSync(dir));
  // #407: set once the scratch object's events have been retracted/suppressed, so
  // the crash-safety pass in `finally` (and the signal handler) skips the work on
  // the happy path and only runs when an interruption hit before cleanup.
  let scratchEventsRetracted = false;
  // #562: the run id under which the workspace daemon durably owns this run's
  // scratch artifact. Set only once registration succeeded (before the file
  // is created); cleanup then requests the daemon's permanent exact-key
  // authority. Unset against a daemon that predates ownership, where cleanup
  // falls back to the finite tombstone below.
  let ownedArtifactRunId: string | undefined;
  // The stage currently being polled, so a mid-flight daemon crash blames the
  // stage that was actually in progress — not the last COMPLETED stage (an
  // off-by-one that also duplicated that stage's name). Advanced before each
  // poll phase below and read by the `DaemonDied` catch.
  let inFlightStage: StageName = 'daemon';

  const finalize = (
    partial: Omit<VerifyResult, 'elapsedMs' | 'monitorId'>,
  ): VerifyResult => ({
    ...partial,
    monitorId: monitor.id,
    elapsedMs: Date.now() - startedAt,
  });

  // The single teardown for the workspace-daemon artifacts (issue #414), shared
  // by the normal `finally` AND the signal handler so an interrupted run cleans
  // up identically: erase verify's scratch events (request the owned artifact's
  // cleanup, or the legacy tombstone / id-scoped retract) and end the throwaway
  // verify session. Reads `trigger`, `session`, `ownedArtifactRunId` and
  // `scratchEventsRetracted` LIVE so it does the right thing at
  // whatever point it fires. Idempotent and best-effort — safe to call twice, and
  // never throws (the daemon may already be gone).
  const teardownWorkspaceArtifacts = async (): Promise<void> => {
    if (
      useWorkspaceDaemon &&
      trigger &&
      trigger.cleanup !== 'none' &&
      !scratchEventsRetracted
    ) {
      try {
        await cleanupScratchEvents(trigger, monitor.id, workspace, daemon, {
          ttlMs: budget.scratchSuppressTtlMs,
          retractWaitMs: TEARDOWN_RETRACT_WAIT_MS,
          ownedArtifactRunId,
        });
        scratchEventsRetracted = true;
      } catch {
        /* best-effort: daemon may already be gone */
      }
    }
    if (session) {
      let dormant = false;
      try {
        const closed = await closeSessionClient(session.id, daemon.socketPath);
        dormant = closed.status === 'dormant';
      } catch {
        /* daemon may already be gone; best-effort cleanup */
      }
      // A session not known to be closed keeps its directory: the daemon still
      // writes there.
      if (!dormant) return;
      // #852: the throwaway session's hook-state directory is verify's own.
      try {
        // A workspace daemon without this guarantee would fail its ticks on the
        // missing directory, so leave the directory to it.
        if (useWorkspaceDaemon && !(await keepsRemovedHookState(daemon)))
          return;
        rmSync(path.dirname(session.hookStatePath), {
          recursive: true,
          force: true,
        });
        const outermost = hookStateParents.at(-1);
        if (outermost !== undefined) {
          removeEmptyDirs(path.join(hookStateRoot, 'sessions'), outermost);
        }
      } catch {
        /* best-effort: never turns a proven delivery into a failure */
      }
    }
  };
  // Arm the async signal cleanup as soon as this run owns a session, so a
  // SIGINT/SIGTERM mid-run (e.g. a command/CI timeout) still cleans up the
  // scratch events and closes the session before exit — no permanent stray state.
  registerSignalCleanup(teardownWorkspaceArtifacts);

  try {
    stages.push({
      name: 'daemon',
      status: 'pass',
      detail: `booted on ${daemon.socketPath}`,
    });

    // Register a throwaway lead session.
    session = await openSessionClient(
      claudeCodeAdapter.createSessionInput({
        hostSessionId: `agentmonitors-verify-${token}`,
        workspacePath: workspace,
      }),
      daemon.socketPath,
    );
    stages.push({
      name: 'session',
      status: 'pass',
      detail: `registered lead session ${session.id}`,
    });
    const sessionId = session.id;

    // Baseline: wait for the monitor's first observation to land.
    inFlightStage = 'baseline';
    const baselineDeadline = Date.now() + budget.baselineMs;
    const baseline = await pollUntil(
      baselineDeadline,
      daemon,
      async () => {
        const rows = await listObservationHistoryClient(
          { monitorId: monitor.id, workspacePath: workspace, limit: 5 },
          daemon.socketPath,
        );
        return rows.length > 0 ? rows[0] : null;
      },
      () => {
        progress(
          `establishing baseline… ${String(Math.round((Date.now() - startedAt) / 1000))}s${budget.intervalMs > 0 ? ` (interval ${String(Math.round(budget.intervalMs / 1000))}s)` : ''}`,
        );
      },
    );
    if (!baseline) {
      stages.push({
        name: 'baseline',
        status: 'fail',
        detail: `no observation within ${String(Math.round(budget.baselineMs / 1000))}s`,
      });
      return finalize({
        ok: false,
        stages,
        failure: {
          kind: 'budget-exceeded',
          message: `the monitor produced no observation within the baseline budget (${String(Math.round(budget.baselineMs / 1000))}s) — the daemon may not be evaluating it (check \`agentmonitors monitor test\`).`,
        },
      });
    }
    stages.push({
      name: 'baseline',
      status: 'pass',
      detail: 'first observation recorded',
    });

    // The last baseline response is the pre-trigger recording frontier. Keep
    // it distinct from the budget clock: a long command may cause an observation
    // before returning, while its intermediate idle ticks cannot prove failure.
    // IDs order records in this same live daemon; second-rounded createdAt does
    // not distinguish old and newly recorded rows within the trigger's second.
    const positiveAfterId = baseline.id;
    let observeFrom: number;
    if (mode === 'manual') {
      observeFrom = Date.now();
      progress(
        `make a REAL change now to something this monitor watches — waiting up to ${String(Math.round(detectCapMs / 1000))}s… ` +
          `(this blocks and does NOT read stdin; a call-and-return agent should use --trigger-cmd '<shell>' instead)`,
      );
      trigger = null;
      stages.push({
        name: 'trigger',
        status: 'skip',
        detail: 'manual — waiting for your change',
      });
    } else if (mode === 'command') {
      // triggerCmd is defined whenever mode === 'command'.
      trigger = buildCommandTrigger(triggerCmd ?? '', workspace, detectCapMs);
      try {
        trigger.fire();
      } catch (error) {
        if (error instanceof TriggerCommandFailed) {
          stages.push({
            name: 'trigger',
            status: 'fail',
            detail: 'trigger command failed',
          });
          return finalize({
            ok: false,
            stages,
            failure: { kind: 'setup', message: error.message },
          });
        }
        throw error;
      }
      observeFrom = Date.now();
      stages.push({
        name: 'trigger',
        status: 'pass',
        detail: trigger.describe,
      });
    } else {
      // The action resolves a target for every auto-mode run before this one.
      if (!autoTarget) throw new Error('auto mode without a trigger target');
      trigger = buildAutoTrigger(autoTarget, workspace, token);
      registerRevert(trigger);
      if (useWorkspaceDaemon && trigger.cleanup === 'owned-artifact') {
        // #562: own the artifact durably BEFORE it exists, so even a run killed
        // right after creating it leaves the daemon able to keep it out of
        // later sessions.
        const registration = await registerScratchArtifact(
          trigger,
          token,
          session.id,
          monitor.id,
          workspace,
          daemon,
        );
        if (registration.kind === 'failed') {
          // Nothing was created, so there is nothing to clean up.
          trigger = null;
          stages.push({
            name: 'trigger',
            status: 'fail',
            detail: 'could not register the verify artifact',
          });
          return finalize({
            ok: false,
            stages,
            failure: { kind: 'setup', message: registration.message },
          });
        }
        if (registration.kind === 'registered') ownedArtifactRunId = token;
      }
      trigger.fire();
      onTriggered();
      observeFrom = Date.now();
      stages.push({
        name: 'trigger',
        status: 'pass',
        detail: trigger.describe,
      });
    }

    // Observe: wait for a post-trigger outcome. The predicate RETURNS the
    // decisive outcome (rather than setting a side-effect variable) so the
    // branch below reads a plain value — 'triggered' (success) or a definitive
    // fail-fast 'no-change'/'no-files-matched' (the trigger did nothing).
    inFlightStage = 'observe';
    const detectDeadline = observeFrom + detectCapMs;
    // Snapshot completion separately from the pre-trigger frontier. Feed this
    // exact response into the first poll so a change already observed during a
    // command is retained. Negative evidence begins after completion; two new
    // no-change records are still required because one scan may be in flight.
    let initialRows:
      | Awaited<ReturnType<typeof listObservationHistoryClient>>
      | undefined = await listObservationHistoryClient(
      { monitorId: monitor.id, workspacePath: workspace, limit: 10 },
      daemon.socketPath,
    );
    const negativeAfterId = initialRows.reduce(
      (latest, { id }) => (id > latest ? id : latest),
      positiveAfterId,
    );
    const observeWindow = createObserveWindow(positiveAfterId, negativeAfterId);
    // Derived budgets allow two acquisition cycles.
    // An explicit timeout remains the cap, measured after trigger exit.
    const observeDeadline = resolveObserveDeadline(
      observeFrom,
      detectDeadline,
      budget.noChangeConfirmMs,
      timeoutOverridden,
    );
    const observeBudgetMs = observeDeadline - observeFrom;
    const observed = await pollUntil<
      'triggered' | 'no-change' | 'no-files-matched'
    >(
      observeDeadline,
      daemon,
      async () => {
        const rows =
          initialRows ??
          (await listObservationHistoryClient(
            { monitorId: monitor.id, workspacePath: workspace, limit: 10 },
            daemon.socketPath,
          ));
        initialRows = undefined;
        return resolveObserveVerdict(rows, observeWindow, mode === 'manual');
      },
      () => {
        progress(
          `waiting for the change to be observed… ${String(Math.round((Date.now() - observeFrom) / 1000))}s / ~${String(Math.round(observeBudgetMs / 1000))}s`,
        );
      },
    );

    if (observed === 'no-change' || observed === 'no-files-matched') {
      stages.push({
        name: 'observe',
        status: 'fail',
        detail:
          observed === 'no-files-matched'
            ? 'no files matched the glob'
            : 'no change detected',
      });
      const noChangeGuidance =
        mode === 'command'
          ? `the --trigger-cmd ran but did not change what this monitor observes. Make sure the command causes a change the monitor detects (e.g. for a command-poll watching \`git status --porcelain\`, a \`--trigger-cmd\` that actually creates or edits a file).`
          : `the trigger did not change what this monitor observes. Re-run with --manual and edit a matching file yourself, or pass --trigger-cmd '<shell>' to have verify make the change itself.`;
      const guidance =
        observed === 'no-files-matched'
          ? `the monitor's globs matched no files. Check watch.globs / watch.cwd, or re-run with --manual.`
          : noChangeGuidance;
      return finalize({
        ok: false,
        stages,
        failure: { kind: observed, message: guidance },
      });
    }
    if (observed !== 'triggered') {
      stages.push({
        name: 'observe',
        status: 'fail',
        detail: `no change observed within ${String(Math.round(observeBudgetMs / 1000))}s`,
      });
      return finalize({
        ok: false,
        stages,
        failure: {
          kind: 'budget-exceeded',
          message: observeWindow.hasGap
            ? `observation history became incomplete during verification; no reliable outcome was established within the budget (${String(Math.round(observeBudgetMs / 1000))}s). ${budgetExceededHint(mode)}`
            : `no change was observed within the budget (${String(Math.round(observeBudgetMs / 1000))}s). ${budgetExceededHint(mode)}`,
        },
      });
    }
    stages.push({
      name: 'observe',
      status: 'pass',
      detail: 'change detected (triggered)',
    });

    // #442 round 20: `detectDeadline` was sized assuming observe resolves
    // within one interval, leaving `budget.postObserveBudgetMs` (settle +
    // high-claim-settle + margin) for materialize/deliver. But the observe
    // stage's OWN deadline can extend past `detectDeadline` for the
    // no-change discriminator. A real `triggered` row landing in that
    // extension window would otherwise hand materialize/deliver an
    // already-expired `detectDeadline` and zero remaining time, failing
    // `budget-exceeded` even though the event is durable (reproduced
    // deterministically: a 20s-interval monitor with a backgrounded trigger
    // whose real change lands ~30s in — observe passes ~40s in, inside the
    // extended window, but the un-carried `detectDeadline` (25s) had already
    // passed — see verify.integration.test.ts). Re-grant materialize/deliver a
    // fresh deadline measured from when observe ACTUALLY resolved, using the
    // same remainder budget — but only for the default derived budget; an
    // explicit `--timeout-ms` keeps `detectDeadline` as the hard total cap
    // (never extended, matching the observe-stage override semantics above).
    const postObserveDeadline = timeoutOverridden
      ? detectDeadline
      : Math.max(detectDeadline, Date.now() + budget.postObserveBudgetMs);

    // Materialize: confirm an unread event exists for the session.
    inFlightStage = 'materialize';
    const event = await pollUntil(postObserveDeadline, daemon, async () => {
      const events = await listEventsClient(
        {
          sessionId,
          unreadOnly: true,
          workspacePath: workspace,
        },
        daemon.socketPath,
      );
      return events.length > 0 ? events.length : null;
    });
    if (!event) {
      stages.push({
        name: 'materialize',
        status: 'fail',
        detail: 'no event materialized',
      });
      return finalize({
        ok: false,
        stages,
        failure: {
          kind: 'budget-exceeded',
          message: `the change was detected but no event materialized for the session within the budget (a notify settle window may still be holding it).`,
        },
      });
    }
    stages.push({
      name: 'materialize',
      status: 'pass',
      detail: `${String(event)} unread event(s)`,
    });

    // Deliver via the real hook-deliver claim path.
    const lifecycle = deliveryLifecycleForUrgency(
      monitor.frontmatter.urgency as Urgency,
    );
    const hookEventName =
      lifecycle === 'turn-interruptible' ? 'UserPromptSubmit' : 'SessionStart';
    inFlightStage = 'deliver';
    // #852: a `normal`/`low` monitor is proved through the post-compact recap,
    // which carries far more than an ordinary turn does. Claim the turn first,
    // through the same hook path, so the report can show what it really gets.
    // `undefined` means the sample was not captured; `null`, nothing delivered.
    let ordinaryTurnContext: string | null | undefined;
    let sampleFailure = '';
    if (lifecycle === 'post-compact') {
      try {
        // Half of what is left, so a slow sample cannot starve the proof claim.
        ordinaryTurnContext = await within(
          (postObserveDeadline - Date.now()) / 2,
          claimAndRender(
            session.id,
            'turn-interruptible',
            daemon.socketPath,
            'UserPromptSubmit',
          ),
        );
      } catch (error) {
        sampleFailure = `; ordinary-turn sample not captured (${error instanceof Error ? error.message : String(error)})`;
      }
    }
    // Same carried deadline as materialize above (#442 round 20) — deliver is
    // the second half of the remainder budget re-granted from observe's
    // actual resolution time, not a second independent extension.
    const additionalContext = await pollUntil(
      postObserveDeadline,
      daemon,
      async () => {
        const rendered = await claimAndRender(
          sessionId,
          lifecycle,
          daemon.socketPath,
          hookEventName,
        );
        return rendered ?? null;
      },
      () => {
        progress(
          lifecycle === 'turn-interruptible'
            ? `awaiting high-urgency claim-settle window…`
            : `claiming delivery…`,
        );
      },
    );
    if (!additionalContext) {
      stages.push({
        name: 'deliver',
        status: 'fail',
        detail: 'claim surfaced nothing',
      });
      return finalize({
        ok: false,
        stages,
        failure: {
          kind: 'delivery-empty',
          message: `the event materialized but the real hook-deliver claim (${lifecycle}) surfaced nothing within the budget.`,
        },
      });
    }
    stages.push({
      name: 'deliver',
      status: 'pass',
      detail: `claimed at ${lifecycle}${sampleFailure}`,
    });

    // #407/#414: the workspace daemon outlives this run, so verify's own trigger
    // file's create/delete events would otherwise reach a later session — its
    // teardown deletion is observed as a real change and delivered first, ahead of
    // the user's actual change. Erase them NOW, scoped to verify's OWN object, via
    // whichever mechanism is safe for that object (see {@link TriggerCleanup}): the
    // synthetic scratch sibling requests its owned artifact's permanent cleanup
    // authority, non-blocking (#414, #562); a real watched file verify created
    // uses the id-scoped retract (#407). Isolated
    // mode needs none of this (its daemon + db are torn down); a pre-existing file
    // verify merely edits is `cleanup: 'none'` and never touched.
    if (useWorkspaceDaemon && trigger && trigger.cleanup !== 'none') {
      await cleanupScratchEvents(trigger, monitor.id, workspace, daemon, {
        ttlMs: budget.scratchSuppressTtlMs,
        retractWaitMs: detectCapMs,
        ownedArtifactRunId,
      });
      scratchEventsRetracted = true;
    }
    return finalize({
      ok: true,
      stages,
      additionalContext,
      provenLifecycle: lifecycle,
      ...(lifecycle === 'turn-interruptible'
        ? { ordinaryTurnContext: additionalContext }
        : ordinaryTurnContext !== undefined
          ? { ordinaryTurnContext }
          : {}),
    });
  } catch (error) {
    if (error instanceof DaemonDied) {
      // Mark the stage that was actually in flight when the daemon died (not the
      // last completed one), then report the daemon's own error.
      appendDaemonCrashStage(stages, inFlightStage);
      return finalize({
        ok: false,
        stages,
        failure: {
          kind: 'daemon-died',
          message: `the daemon exited (code ${error.code === null ? 'null' : String(error.code)}) before delivery completed.`,
        },
        daemonStderr: error.daemonStderr,
      });
    }
    throw error;
  } finally {
    // #407/#414/#562 crash-safety: on the happy path the cleanup above already ran
    // (scratchEventsRetracted); if an error interrupted the run before that,
    // teardown runs the same object-appropriate cleanup now (owned-artifact
    // cleanup request for the synthetic scratch key; id-scoped retract for a real
    // created file) so nothing lingers for a later session. Teardown runs BEFORE
    // the revert so an owned artifact's deletion is already filtered when it is
    // observed; each cleanup path deletes the file itself. If the daemon is gone
    // (the socket call fails), it gives a registered artifact cleanup authority
    // when this run's session is reaped as stale — documented in 005 §16.
    await teardownWorkspaceArtifacts();
    if (trigger) trigger.revert();
    // Disarm the module-level signal cleanup so a later run (or a stray signal
    // after this run returns) never acts on this run's now-closed session.
    clearSignalCleanup();
  }
}

/**
 * Claim + render exactly as `hook deliver` does after resolving a session
 * (issue #442, PR #442 round-9 review): reuses the SAME shared
 * reserve → validate-fit → render → commit flow
 * (`reserveRenderAndCommitHookDelivery`, `hook.ts`) `hook deliver` itself
 * calls — including the post-reservation candidate-growth check
 * (`reserveSizedHookDelivery`'s `settledWorkRemainsBeyondClaim`) — rather than
 * a bespoke preview → direct `claimDeliveryClient` → render sequence of its
 * own. Before this fix, `verify` could pass even when the production
 * claimed-set-equals-rendered-set contract (§5.5) was violated: a
 * substitution race between `verify`'s own preview and its direct claim could
 * replace the previewed events with larger blocks under the same count,
 * durably claim all the replacements, and let the renderer silently omit
 * already-claimed blocks — exactly the bug `reserveSizedHookDelivery` exists
 * to close on the real hook path. Returns the rendered `additionalContext`,
 * or null when nothing surfaces. The commit happens only after this function
 * has captured the rendered output (never before), mirroring `hook deliver`'s
 * own render-before-commit ordering.
 */
async function claimAndRender(
  sessionId: string,
  lifecycle: 'turn-interruptible' | 'post-compact',
  socketPath: string,
  hookEventName: string,
): Promise<string | null> {
  const flow = await reserveRenderAndCommitHookDelivery(
    sessionId,
    lifecycle,
    socketPath,
    hookEventName,
  );
  if (!flow) return null;
  const additionalContext =
    flow.output?.hookSpecificOutput.additionalContext ?? null;
  await flow.commit();
  return additionalContext;
}

/** Whether the daemon leaves an ended session's removed hook state alone. */
async function keepsRemovedHookState(daemon: IsolatedDaemon): Promise<boolean> {
  const reply: unknown = await callDaemon(
    'ping',
    {},
    { socketPath: daemon.socketPath },
  );
  return (
    typeof reply === 'object' &&
    reply !== null &&
    'keepsRemovedHookState' in reply &&
    reply.keepsRemovedHookState === true
  );
}

/**
 * Register durable, exact ownership of verify's synthetic scratch artifact with
 * the workspace daemon before the file is created (issue #562). A daemon that
 * predates ownership answers "unsupported": the run then proceeds with the
 * legacy finite tombstone at cleanup, unless the scratch name carries literal
 * text that daemon's tombstone would reject (issue #839), which would leave the
 * events in lead sessions. Any other failure refuses to create the artifact at
 * all, rather than create one the daemon cannot attribute.
 */
async function registerScratchArtifact(
  trigger: Trigger,
  runId: string,
  ownerSessionId: string,
  monitorId: string,
  workspace: string,
  daemon: IsolatedDaemon,
): Promise<
  | { kind: 'registered' }
  | { kind: 'unsupported' }
  | { kind: 'failed'; message: string }
> {
  const legacyName = isLegacyScratchPath(trigger.objectKey);
  const restartHint = `restart it (\`agentmonitors daemon stop --socket ${daemon.socketPath}\`, then re-run verify), or drop --use-workspace-daemon.`;
  try {
    await registerVerifyArtifactClient(
      {
        runId,
        ownerSessionId,
        workspacePath: workspace,
        monitorId,
        objectKey: trigger.objectKey,
      },
      daemon.socketPath,
    );
    return { kind: 'registered' };
  } catch (error) {
    if (error instanceof DaemonUnsupportedRequestError) {
      if (!legacyName) {
        return {
          kind: 'failed',
          message: `the workspace daemon was started by an older agentmonitors that cannot clean up a scratch file named ${path.basename(trigger.objectKey)}, so verify did not create it. To continue, ${restartHint}`,
        };
      }
      progress(
        'daemon predates verify artifact ownership; using its time-limited cleanup…',
      );
      return { kind: 'unsupported' };
    }
    if (error instanceof DaemonDied) throw error;
    const hint = legacyName
      ? ''
      : ` A workspace daemon started by an older agentmonitors does not accept this scratch name; ${restartHint}`;
    return {
      kind: 'failed',
      message: `the workspace daemon refused to register the verify scratch artifact, so verify did not create it: ${error instanceof Error ? error.message : String(error)}.${hint}`,
    };
  }
}

/**
 * Route verify's trigger to the cleanup mechanism that is SAFE for its object
 * (issue #418), the single seam that keeps the mechanisms' domains from
 * overlapping (see {@link TriggerCleanup}):
 *
 * - `'owned-artifact'` with a registered run → request the daemon's permanent
 *   exact-key cleanup authority FIRST, then delete the scratch file, so even its
 *   deletion is filtered on arrival (issue #562). Non-blocking.
 * - `'owned-artifact'` against a daemon that predates ownership →
 *   {@link suppressScratchEvents} (finite tombstone). If that daemon also
 *   predates the `events.suppressObject` verb it answers "unsupported"; we
 *   degrade to the id-scoped retract rather than failing an
 *   otherwise-successful run (issue #418). Any OTHER error propagates.
 * - `'retract-by-id'` → {@link retractScratchEventsById} (real watched path verify
 *   created; retract only the exact observed ids).
 */
async function cleanupScratchEvents(
  trigger: Trigger,
  monitorId: string,
  workspace: string,
  daemon: IsolatedDaemon,
  opts: {
    ttlMs: number;
    retractWaitMs: number;
    ownedArtifactRunId: string | undefined;
  },
): Promise<void> {
  if (trigger.cleanup === 'owned-artifact') {
    if (opts.ownedArtifactRunId !== undefined) {
      progress('cleaning up the verify artifact and retiring its events…');
      try {
        await requestVerifyArtifactCleanupClient(
          opts.ownedArtifactRunId,
          daemon.socketPath,
        );
      } finally {
        // Delete the scratch file (idempotent — the `finally` revert becomes a
        // no-op). If the request failed, the daemon still owns the artifact and
        // gives it cleanup authority when this run's session ends or is reaped.
        trigger.revert();
      }
      return;
    }
    try {
      await suppressScratchEvents(
        trigger,
        monitorId,
        workspace,
        daemon,
        opts.ttlMs,
      );
      return;
    } catch (error) {
      if (!(error instanceof DaemonUnsupportedRequestError)) throw error;
      progress(
        'daemon predates suppressObject; retracting scratch events by id…',
      );
      // Fall through to the id-scoped retract below (the file is already deleted).
    }
  }
  await retractScratchEventsById(
    trigger,
    monitorId,
    workspace,
    daemon,
    Date.now() + opts.retractWaitMs,
  );
}

/**
 * Legacy cleanup for a daemon that predates verify artifact ownership (issue
 * #562): erase the events verify's own SYNTHETIC scratch file produced against a
 * PERSISTENT workspace daemon (issue #407/#414). Deletes the scratch file, then in
 * ONE non-blocking IPC call retracts the (already-delivered) create event AND
 * installs a durable, self-expiring tombstone so the daemon auto-retracts the
 * file's pending `File deleted: agentmonitors-verify-…` on the very tick it
 * materializes — before any later session can observe it.
 *
 * This deliberately does NOT wait for the deletion to re-materialize (the #407
 * approach, which cost a whole extra poll interval + settle and doubled verify's
 * `--use-workspace-daemon` runtime — issue #414). The tombstone is scoped to
 * verify's OWN synthetic scratch key (basename
 * `<prefix>agentmonitors-verify-<token><suffix>`),
 * which no real monitored object ever shares, so the daemon-side by-key sweep can
 * only ever erase verify's artifacts, never a real event at a genuine path. It is
 * therefore used ONLY for a `cleanup: 'owned-artifact'` trigger — a literal watched
 * file verify created goes through {@link retractScratchEventsById} instead.
 */
async function suppressScratchEvents(
  trigger: Trigger,
  monitorId: string,
  workspace: string,
  daemon: IsolatedDaemon,
  ttlMs: number,
): Promise<void> {
  const { objectKey } = trigger;
  // Delete the scratch file (idempotent — the `finally` revert becomes a no-op).
  trigger.revert();
  progress('cleaning up the verify artifact and suppressing its events…');
  await suppressObjectEventsClient(
    { monitorId, objectKey, ttlMs, workspacePath: workspace },
    daemon.socketPath,
  );
}

/**
 * Erase the events verify's own trigger produced when its `objectKey` is a REAL
 * watched path (a literal single-file glob whose file verify created — issue
 * #407/#418). Deletes the file, WAITS for the daemon to materialize the deletion
 * event (so this monitor's rows for the object now number both a create and a
 * delete), then retracts by those exact observed ids.
 *
 * The wait costs a poll interval — the very cost #414's tombstone avoids — but it
 * is unavoidable here: a by-key sweep at a real path would eat a LATER genuine
 * event at that same path within the tombstone window, so a durable tombstone is
 * unsafe. Deleting only the observed ids bounds the blast radius to verify's own
 * two events and can never touch a real event that merely shares the path. This
 * rare case (verify creating a literal watched file that didn't exist) is the only
 * one that pays the wait; the common scratch-sibling case stays non-blocking.
 *
 * Best-effort on the wait: if the deletion is not observed within the budget the
 * create event is still retracted, so at minimum the create never lingers.
 */
async function retractScratchEventsById(
  trigger: Trigger,
  monitorId: string,
  workspace: string,
  daemon: IsolatedDaemon,
  deadline: number,
): Promise<void> {
  const { objectKey } = trigger;
  // Delete the file (idempotent — the `finally` revert becomes a no-op).
  trigger.revert();
  progress('cleaning up the verify artifact and retracting its events…');
  const settled = await pollUntil<MonitorEventRecord[]>(
    deadline,
    daemon,
    async () => {
      const events = await listEventsClient(
        { monitorId, objectKey, workspacePath: workspace },
        daemon.socketPath,
      );
      return events.length >= 2 ? events : null;
    },
  );
  const observed =
    settled ??
    (await listEventsClient(
      { monitorId, objectKey, workspacePath: workspace },
      daemon.socketPath,
    ));
  const eventIds = observed.map((event) => event.id);
  if (eventIds.length === 0) return;
  await retractObjectEventsClient(
    { monitorId, objectKey, eventIds, workspacePath: workspace },
    daemon.socketPath,
  );
}

/** Reverts registered for crash-safe cleanup (SIGINT/SIGTERM). */
const pendingReverts = new Set<Trigger>();
// The current run's async teardown (clean up scratch events, close the verify
// session), run best-effort on a caught signal before exit (issue #414).
let asyncSignalCleanup: (() => Promise<void>) | null = null;
let signalsInstalled = false;
// Cap how long a caught signal waits on the async daemon cleanup, so a wedged
// daemon can never hang process exit.
const SIGNAL_CLEANUP_TIMEOUT_MS = 4_000;

function installSignalHandlers(): void {
  if (signalsInstalled) return;
  signalsInstalled = true;
  const handler = (): void => {
    // Sync file reverts first — guaranteed fast, so the scratch file is gone even
    // if the daemon IPC below hangs or the process is force-killed next.
    for (const t of pendingReverts) {
      try {
        t.revert();
      } catch {
        /* best-effort */
      }
    }
    const cleanup = asyncSignalCleanup;
    if (!cleanup) {
      process.exit(130);
      return;
    }
    // Best-effort async cleanup (clean up scratch events, close the verify
    // session) so a signal-killed --use-workspace-daemon run leaves no permanent
    // stray state (issue #414), bounded so it can never hang exit.
    void Promise.race([
      cleanup().catch(() => undefined),
      delay(SIGNAL_CLEANUP_TIMEOUT_MS),
    ]).finally(() => {
      process.exit(130);
    });
  };
  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
}

function registerRevert(trigger: Trigger): void {
  pendingReverts.add(trigger);
  installSignalHandlers();
}

/** Arm the run's async signal teardown (issue #414). */
function registerSignalCleanup(cleanup: () => Promise<void>): void {
  asyncSignalCleanup = cleanup;
  installSignalHandlers();
}

/** Disarm the async signal teardown once a run has cleaned up (issue #414). */
function clearSignalCleanup(): void {
  asyncSignalCleanup = null;
  pendingReverts.clear();
}

export const verifyCommand = new Command('verify')
  .description(
    'Prove a monitor delivers end-to-end: boot, trigger a real change, confirm delivery',
  )
  .argument(
    '[monitor]',
    'Monitor id to verify (defaults to the sole monitor in the workspace)',
  )
  .option(
    '--dir <path>',
    'Directory containing monitor definitions (defaults to <workspace>/.claude/monitors)',
  )
  .option(
    '--workspace <path>',
    'Workspace path (defaults to the enclosing project of the current directory)',
  )
  .option(
    '--manual',
    'Skip auto-trigger; prompt you to make the change and watch for it (blocks; does not read stdin)',
  )
  .option(
    '--trigger-cmd <shell>',
    "Decoupled trigger: after baseline, verify runs this shell command itself to cause the watched change, then observes/materializes/delivers — a single self-contained run for a source it can't auto-trigger (command-poll, api-poll, schedule, incoming-changes)",
  )
  .option(
    '--use-workspace-daemon',
    "Run against the workspace's real daemon/db (leaves it running so a follow-up `doctor` is green) instead of an isolated one",
  )
  .option(
    '--timeout-ms <ms>',
    'Set the post-trigger detection budget in milliseconds. Required for cron, where it also sets the baseline budget',
    collectIntegerOption,
  )
  .addOption(
    new Option('--format <format>', 'Output format')
      .choices(['text', 'json'])
      .default('text'),
  )
  .action(
    async (
      monitorArg: string | undefined,
      options: {
        dir?: string;
        workspace?: string;
        manual?: boolean;
        triggerCmd?: string;
        useWorkspaceDaemon?: boolean;
        timeoutMs?: IntegerOptionInput;
        format: string;
      },
    ) => {
      const json = options.format === 'json';
      // Validate an explicit cap before monitor discovery or daemon setup. An
      // omitted cap still uses the monitor-derived detection budget.
      let overrideMs: number | undefined;
      if (options.timeoutMs !== undefined) {
        const timeout = parseIntegerOptions({
          timeoutMs: {
            flag: '--timeout-ms',
            raw: options.timeoutMs,
            min: 1,
            max: MAX_TIMER_DELAY_MS,
          },
        });
        if (!timeout.ok) {
          reportError(timeout.message, json);
          return;
        }
        overrideMs = timeout.values.timeoutMs;
      }
      const workspace = path.resolve(options.workspace ?? findWorkspaceRoot());
      const monitorsDir = options.dir
        ? path.resolve(options.dir)
        : path.join(workspace, '.claude', 'monitors');

      // --manual and --trigger-cmd are mutually exclusive: one waits for an
      // out-of-band change, the other makes the change itself. An empty
      // --trigger-cmd is a mistake, not a no-op trigger.
      if (options.manual === true && options.triggerCmd !== undefined) {
        reportError(
          'Pass either --manual or --trigger-cmd, not both: --manual waits for you to make the change, --trigger-cmd makes it for you.',
          json,
        );
        return;
      }
      if (options.triggerCmd?.trim().length === 0) {
        reportError('--trigger-cmd requires a non-empty shell command.', json);
        return;
      }

      let daemon: IsolatedDaemon | undefined;
      // Set before anything is created, so verify's own file cannot hide it.
      let matchesNoFiles = false;
      let resolvedMonitorId: string | undefined;
      // Whether a trigger ran, for the error path, which has no stage list.
      let triggerFired = false;
      let autoTarget: AutoTarget | undefined;
      const withWarnings = (result: VerifyResult): VerifyResult =>
        matchesNoFiles
          ? {
              ...result,
              warnings: [
                {
                  id: result.monitorId,
                  warning: zeroMatchGlobWarning(
                    result.stages.some(
                      (stage) =>
                        stage.name === 'trigger' && stage.status === 'pass',
                    ),
                    autoTarget?.kind,
                  ),
                },
              ],
            }
          : result;
      try {
        const monitor = await resolveMonitor(monitorsDir, monitorArg);
        resolvedMonitorId = monitor.id;

        // The source must be registered (else the daemon can never observe it).
        const registry = new SourceRegistry();
        registerCoreSources(registry);
        const source = registry.get(monitor.frontmatter.watch.type);
        if (!source) {
          throw new VerifySetupError(
            `Unknown source "${monitor.frontmatter.watch.type}" for monitor "${monitor.id}". Available: ${registry.names().join(', ')}.`,
          );
        }

        matchesNoFiles =
          (await watchTargetWarning(monitor.frontmatter.watch, workspace)) ===
          ZERO_MATCH_GLOB_WARNING;
        // Real hook delivery is silent in a workspace that was never enabled, so
        // a PASS there would be false (issue #852).
        if (!readLocalState(workspace).enabled) {
          const failed: VerifyResult = {
            ok: false,
            monitorId: monitor.id,
            stages: [
              {
                name: 'enabled',
                status: 'fail',
                detail: 'monitoring is not enabled for this workspace',
              },
            ],
            failure: {
              kind: 'setup',
              message: `this workspace is not enabled, so a real session would be delivered nothing. Run \`agentmonitors init --enable-only\` in ${workspace}, then re-run verify.`,
            },
            elapsedMs: 0,
            channelRoute: workspaceChannelRoute(workspace, new Date()),
          };
          const warned = withWarnings(failed);
          console.log(
            json ? renderVerifyJson(warned) : renderVerifyText(warned),
          );
          process.exitCode = 1;
          return;
        }

        // Decide what the auto-trigger will write before booting anything, so
        // an underivable path fails at once (issue #839).
        const token = randomBytes(6).toString('hex');
        if (options.manual !== true && options.triggerCmd === undefined) {
          const resolved = resolveAutoTarget(monitor, workspace, token);
          if (resolved.kind === 'error') {
            const failed: VerifyResult = {
              ok: false,
              monitorId: monitor.id,
              stages: [
                { name: 'trigger', status: 'fail', detail: resolved.detail },
              ],
              failure: { kind: 'setup', message: resolved.message },
              elapsedMs: 0,
              channelRoute: workspaceChannelRoute(workspace, new Date()),
            };
            const warned = withWarnings(failed);
            console.log(
              json ? renderVerifyJson(warned) : renderVerifyText(warned),
            );
            process.exitCode = 1;
            return;
          }
          autoTarget = resolved;
          progress(describeAutoTarget(autoTarget));
        }

        const useWorkspace = options.useWorkspaceDaemon === true;
        const cadence = useWorkspace
          ? resolveMonitorCadence(monitor.frontmatter)
          : resolveMonitorCadenceForSource(monitor.frontmatter, source);
        let budget = requireVerifyBudget(
          monitor,
          {
            intervalMs: cadence.kind === 'interval' ? cadence.intervalMs : null,
          },
          overrideMs,
        );
        daemon = useWorkspace
          ? await useWorkspaceDaemon(monitorsDir, workspace)
          : await bootIsolatedDaemon(monitorsDir, workspace);
        if (useWorkspace) {
          const timing = await workspaceVerifyTiming(
            daemon.socketPath,
            monitor.id,
            workspace,
          );
          if (timing) {
            const daemonBudget = requireVerifyBudget(
              monitor,
              timing,
              overrideMs,
            );
            budget = withVerifyBudgetFloor(daemonBudget, budget);
          }
        }

        const result = await runVerification({
          monitor,
          workspace,
          daemon,
          budget,
          detectCapMs: overrideMs ?? budget.detectMs,
          timeoutOverridden: overrideMs !== undefined,
          manual: options.manual === true,
          useWorkspaceDaemon: useWorkspace,
          triggerCmd: options.triggerCmd,
          token,
          autoTarget,
          onTriggered: () => {
            triggerFired = true;
          },
        });

        const reported = withWarnings({
          ...result,
          channelRoute: workspaceChannelRoute(workspace, new Date()),
        });
        console.log(
          json ? renderVerifyJson(reported) : renderVerifyText(reported),
        );
        if (!result.ok) process.exitCode = 1;
      } catch (error) {
        if (error instanceof DaemonDied) {
          // Boot-time crash: surface the daemon's own error (issue #398).
          const result: VerifyResult = {
            ok: false,
            monitorId: resolvedMonitorId ?? monitorArg ?? '(unresolved)',
            stages: [
              { name: 'daemon', status: 'fail', detail: 'failed to boot' },
            ],
            failure: {
              kind: 'daemon-died',
              message: `the daemon exited (code ${error.code === null ? 'null' : String(error.code)}) during boot.`,
            },
            daemonStderr: error.daemonStderr,
            elapsedMs: 0,
          };
          const warned = withWarnings(result);
          console.log(
            json ? renderVerifyJson(warned) : renderVerifyText(warned),
          );
          process.exitCode = 1;
        } else {
          const message =
            error instanceof Error ? error.message : String(error);
          // The warning may explain the error itself (e.g. a literal path in
          // a directory that does not exist), so it must not be lost here.
          reportError(
            message,
            json,
            matchesNoFiles && resolvedMonitorId !== undefined
              ? [
                  {
                    id: resolvedMonitorId,
                    warning: zeroMatchGlobWarning(
                      triggerFired,
                      autoTarget?.kind,
                    ),
                  },
                ]
              : undefined,
          );
        }
      } finally {
        if (daemon) await daemon.teardown();
      }
    },
  );

/**
 * The workspace's channel route as the channel servers report it (006
 * §4.5.2): `confirmed` if any live channel for this workspace has had a push
 * confirmed by the host, `unproven` if one is running without that, and
 * `not-running` if none is present. When the registry cannot establish a
 * channel's presence or route because evidence is unreadable or uses a newer
 * format, report `unavailable` unless a readable record proves confirmation.
 * @internal
 */
export function workspaceChannelRoute(
  workspace: string,
  now: Date,
): VerifyChannelRoute {
  const { records, readFailed, newerSchemaPresent, unreadableChannelRecord } =
    readTransportHeartbeatsResult();
  if (readFailed) return 'unavailable';
  const live = records.filter(
    (heartbeat) =>
      heartbeat.transport === 'channel' &&
      path.resolve(heartbeat.workspacePath) === path.resolve(workspace) &&
      !isHeartbeatStale(heartbeat, now),
  );
  if (live.some((heartbeat) => channelRouteOf(heartbeat).state === 'confirmed'))
    return 'confirmed';
  if (newerSchemaPresent || unreadableChannelRecord) return 'unavailable';
  return live.length === 0 ? 'not-running' : 'unproven';
}
