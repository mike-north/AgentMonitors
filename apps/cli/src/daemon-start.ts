/**
 * Start or join the daemon for a hook (002 §10.8 start-attempt rules).
 *
 * SessionStart and the delivery hooks share this one path. It is keyed on the
 * socket that the existing resolver returns, so moving to a per-user socket
 * changes only the key. A hook calls it only after its own ping found no
 * daemon: with a daemon answering, a hook does no recovery work at all.
 */
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { shellSingleQuote, writePrivateFileAtomic } from '@agentmonitors/core';
import { z } from 'zod';
import { getCliVersion } from './cli-version.js';
import {
  acquireLock,
  daemonAvailable,
  ensureSocketDir,
  releaseLock,
  resolveSocketPath,
} from './daemon-ipc.js';
import { DAEMON_PROTOCOL_VERSION } from './daemon-methods.js';
import { spawnDetachedDaemon } from './detached-spawn.js';
import { daemonStatusClient } from './runtime-client.js';
import { MAX_TIMER_DELAY_MS, parseIntegerOption } from './integer-option.js';
import type { LocalState } from './local-state.js';
import { workspacePaths } from './workspace-paths.js';

/** How long the starter waits for the daemon it spawned to answer. @internal */
export const DAEMON_START_WAIT_MS = 8_000;
/** How long a hook waits for another starter's daemon. @internal */
export const DAEMON_JOIN_WAIT_MS = 2_000;
/** A spawn lock older than this is taken over whatever its owner. @internal */
export const SPAWN_LOCK_STALE_MS = 30_000;
/** The start-attempt record keeps this many attempts. @internal */
export const START_RECORD_LIMIT = 10;
/**
 * How long a launched detached starter has to reach the spawn lock. A launch
 * still unclaimed after this counts as a failed start (002 §10.8).
 * @internal
 */
export const LAUNCH_READY_MS = DAEMON_START_WAIT_MS;
/** Names the launch a detached starter answers (002 §10.8). @internal */
export const START_LAUNCH_ENV = 'AGENTMONITORS_START_LAUNCH_ID';
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 10 * 60_000;

/** Why a hook could not restore delivery. @internal */
export type DaemonStartReason =
  | 'pending'
  | 'backoff'
  | 'refused'
  | 'failed'
  | 'uncertain';

/** The outcome of {@link startOrJoinDaemon}. @internal */
export type DaemonStartResult =
  | { status: 'ready'; started: boolean }
  | { status: DaemonStartReason; message: string };

/** The endpoint and settings a started daemon runs with. @internal */
export interface DaemonStartTarget {
  workspacePath: string;
  socket: string;
  db: string;
  monitorsDir: string;
  reapAfterMs?: number;
}

const attemptSchema = z.object({
  at: z.number(),
  pid: z.number(),
  cliVersion: z.string(),
  origin: z.enum(['hook', 'manual']),
  outcome: z.enum(['started', 'failed', 'timed-out']),
  exitCode: z.number().nullable().optional(),
  signal: z.string().nullable().optional(),
  /** The stored retry deadline after this attempt; absent on a success. */
  nextAttemptAt: z.number().optional(),
  /** The launch this attempt gave up on. */
  launchId: z.string().optional(),
  /** A daemon was confirmed serving after this failure: the count restarts. */
  served: z.boolean().optional(),
});
const launchSchema = z.object({
  at: z.number(),
  pid: z.number(),
  id: z.string().optional(),
});
const recordSchema = z.object({
  version: z.literal(1),
  attempts: z.array(attemptSchema),
  /** A detached starter launched but not yet seen at the spawn lock. */
  launch: launchSchema.optional(),
});
type StartRecord = z.infer<typeof recordSchema>;

/** One start attempt. @internal */
export type StartAttempt = z.infer<typeof attemptSchema>;

/**
 * The endpoint's identity: the socket's directory resolved through symlinks,
 * so every data root that reaches one endpoint shares one lock and record.
 */
function endpointKey(socket: string): string {
  const resolved = path.resolve(socket);
  try {
    return path.join(
      realpathSync(path.dirname(resolved)),
      path.basename(resolved),
    );
  } catch {
    return resolved;
  }
}

/** Paths of the spawn lock and start-attempt record for an endpoint. @internal */
export function startRecordPaths(socket: string): {
  lock: string;
  record: string;
} {
  const key = endpointKey(socket);
  return { lock: `${key}.spawn.lock.d`, record: `${key}.starts.json` };
}

function readStartRecord(socket: string): StartRecord {
  try {
    const text = readFileSync(startRecordPaths(socket).record, 'utf8');
    return recordSchema.parse(JSON.parse(text));
  } catch {
    return { version: 1, attempts: [] };
  }
}

function writeStartRecord(socket: string, record: StartRecord): void {
  writePrivateFileAtomic(
    startRecordPaths(socket).record,
    `${JSON.stringify(
      { ...record, attempts: record.attempts.slice(-START_RECORD_LIMIT) },
      null,
      2,
    )}\n`,
  );
}

/** Read the attempts, oldest first. A missing or unreadable record is empty. @internal */
export function readStartAttempts(socket: string): StartAttempt[] {
  return readStartRecord(socket).attempts;
}

function backoffDelay(failures: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
}

function consecutiveFailures(attempts: readonly StartAttempt[]): number {
  let failures = 0;
  for (let index = attempts.length - 1; index >= 0; index--) {
    const attempt = attempts[index];
    if (attempt?.outcome === 'started' || attempt?.served) break;
    failures++;
  }
  return failures;
}

/** Append an attempt, storing the retry deadline it sets. */
function appendStartAttempt(socket: string, attempt: StartAttempt): void {
  const record = readStartRecord(socket);
  const attempts = [...record.attempts, attempt];
  const failures = consecutiveFailures(attempts);
  const stored: StartAttempt =
    failures === 0
      ? attempt
      : { ...attempt, nextAttemptAt: attempt.at + backoffDelay(failures) };
  writeStartRecord(socket, {
    ...record,
    attempts: [...record.attempts, stored],
  });
}

/** The backoff in force after consecutive failed attempts, if any. @internal */
export function startBackoff(
  attempts: readonly StartAttempt[],
  now = Date.now(),
): { failures: number; until: number; clamped: boolean } | undefined {
  const failures = consecutiveFailures(attempts);
  const latest = attempts.at(-1);
  if (failures === 0 || !latest) return undefined;
  const stored = latest.nextAttemptAt ?? latest.at + backoffDelay(failures);
  // A clock stepped back cannot hold restarts off for longer than the cap.
  const cap = now + BACKOFF_MAX_MS;
  const until = Math.min(stored, cap);
  return until > now ? { failures, until, clamped: stored > cap } : undefined;
}

/** Whether the workspace runs on its derived default socket and database. @internal */
export function isDefaultEndpoint(
  workspacePath: string,
  socket: string,
  db: string,
): boolean {
  const defaults = workspacePaths(workspacePath);
  return (
    socket === resolveSocketPath(defaults.socket) &&
    path.resolve(db) === defaults.db
  );
}

/**
 * The daemon a hook may start for this workspace. SessionStart starts the
 * workspace's configured endpoint, as it always has. A delivery hook restarts
 * only a workspace on its derived default socket and database, with no
 * endpoint override in force; any other endpoint is refused with the exact
 * command that restarts it.
 * @internal
 */
export function resolveStartTarget(
  workspacePath: string,
  state: LocalState,
  socket: string,
  origin: 'session-start' | 'delivery',
  socketOverride?: string,
): DaemonStartTarget | { refused: string } {
  const paths = workspacePaths(workspacePath);
  const db = state.db ?? paths.db;
  const reap = state.reapAfterMs;
  const target: DaemonStartTarget = {
    workspacePath,
    socket,
    db,
    monitorsDir: path.join(workspacePath, '.claude', 'monitors'),
    ...(reap !== undefined &&
    parseIntegerOption('--reap-after-ms', String(reap), {
      min: 0,
      max: MAX_TIMER_DELAY_MS,
    }).ok
      ? { reapAfterMs: reap }
      : {}),
  };
  if (origin === 'session-start') return target;
  const overridden =
    socketOverride !== undefined ||
    Boolean(process.env['AGENTMONITORS_SOCKET']) ||
    Boolean(process.env['AGENTMONITORS_DB']);
  if (!overridden && isDefaultEndpoint(workspacePath, socket, db))
    return target;
  return {
    refused:
      `Monitor delivery is down: no daemon answers at ${socket}. This workspace uses a custom daemon endpoint, so it is not restarted automatically. ` +
      `Run \`${restartCommand(target)}\` to restart it.`,
  };
}

/** Test seams for the start-or-join path. @internal */
export interface DaemonStartDeps {
  ping(socket: string): Promise<boolean>;
  socketAccepts(socket: string): Promise<boolean>;
  /** The pid of the daemon answering at the socket, if it says. */
  servingPid(socket: string): Promise<number | undefined>;
  spawn: typeof spawnDetachedDaemon;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Whether something accepts connections at the socket. */
function socketAccepts(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const connection = net.connect(socket);
    const done = (value: boolean) => {
      connection.destroy();
      resolve(value);
    };
    connection.setTimeout(500, () => {
      done(true);
    });
    connection.once('connect', () => {
      done(true);
    });
    connection.once('error', () => {
      done(false);
    });
  });
}

const defaultDeps: DaemonStartDeps = {
  ping: (socket) => daemonAvailable(socket),
  socketAccepts,
  servingPid: async (socket) => {
    try {
      return (await daemonStatusClient(socket)).pid;
    } catch {
      return undefined;
    }
  },
  spawn: spawnDetachedDaemon,
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
};

/** Options for {@link startOrJoinDaemon}. @internal */
export interface StartOrJoinOptions {
  /** How long the starter waits for its daemon. */
  waitMs?: number;
  /**
   * Hand a needed start to a detached starter instead of spawning here, for
   * a hook whose host deadline cannot cover the wait. The result is pending.
   */
  detach?: (launchId: string) => void;
  /** This caller is the detached starter for that launch. */
  launchId?: string | undefined;
  /** How long to wait for another starter's daemon. */
  joinWaitMs?: number;
  deps?: Partial<DaemonStartDeps>;
}

/**
 * The notice for a daemon on another protocol version. Hooks make no
 * lifecycle or delivery writes to it (002 §10.4).
 * @internal
 */
export function describeIncompatibleDaemon(
  socket: string,
  protocol: number | undefined,
): string {
  const theirs =
    protocol === undefined
      ? 'an Agent Monitors release that predates daemon protocol versions'
      : `daemon protocol ${String(protocol)}`;
  return (
    `Monitor delivery is paused: the daemon at ${socket} runs ${theirs}, and this CLI uses protocol ${String(DAEMON_PROTOCOL_VERSION)}. ` +
    `Run \`agentmonitors daemon stop --socket ${shellSingleQuote(socket)}\`; the next session start or prompt starts a daemon from this CLI.`
  );
}

function doctorCommand(target: DaemonStartTarget): string {
  return `agentmonitors doctor --workspace ${shellSingleQuote(target.workspacePath)}`;
}

/**
 * The command a person runs to restart the daemon now; a manual `daemon run`
 * ignores the backoff. An `AGENTMONITORS_DB` override wins, as for the hook.
 */
function restartCommand(target: DaemonStartTarget): string {
  const q = shellSingleQuote;
  const envDb = process.env['AGENTMONITORS_DB'];
  const db = envDb === undefined || envDb === '' ? target.db : envDb;
  return `AGENTMONITORS_DB=${q(db)} agentmonitors daemon run --detach --workspace ${q(target.workspacePath)} --socket ${q(target.socket)} ${q(target.monitorsDir)}`;
}

function describeExit(attempt: StartAttempt): string {
  if (attempt.signal) return `was killed by ${attempt.signal}`;
  if (attempt.exitCode !== undefined && attempt.exitCode !== null)
    return `exited with code ${String(attempt.exitCode)}`;
  return 'could not be spawned';
}

/**
 * Start the daemon for `target`, or join a start already under way. The
 * caller has already found no compatible daemon answering at the socket.
 * @internal
 */
export async function startOrJoinDaemon(
  target: DaemonStartTarget,
  options: StartOrJoinOptions = {},
): Promise<DaemonStartResult> {
  const deps = { ...defaultDeps, ...options.deps };
  const { socket } = target;
  const waitMs = options.waitMs ?? DAEMON_START_WAIT_MS;
  const doctor = doctorCommand(target);

  const waitForDaemon = async (budgetMs: number): Promise<boolean> => {
    const deadline = deps.now() + budgetMs;
    for (;;) {
      if (await deps.ping(socket)) return true;
      if (deps.now() >= deadline) return false;
      await deps.sleep(150);
    }
  };
  const backoffResult = (locked = false): DaemonStartResult | undefined => {
    const now = deps.now();
    const backoff = startBackoff(readStartAttempts(socket), now);
    if (!backoff) return undefined;
    if (backoff.clamped) saveClampedDeadline(socket, backoff.until, locked);
    return {
      status: 'backoff',
      message:
        `Monitor delivery is down: the daemon failed to start ${String(backoff.failures)} time(s) in a row, ` +
        `so automatic starts are paused until ${new Date(backoff.until).toISOString()}. ` +
        `To restart it now, run \`${restartCommand(target)}\`. Run \`${doctor}\` to see why.`,
    };
  };

  try {
    ensureSocketDir(socket);
    // Something holds the socket but did not answer the hook's ping: a busy
    // or wedged daemon. Starting another would only fail to bind.
    if (await deps.socketAccepts(socket)) {
      // A daemon another hook just started accepts before it answers; ask
      // once more before calling it wedged.
      if (await deps.ping(socket)) {
        recordDaemonServing(socket);
        return { status: 'ready', started: false };
      }
      return {
        status: 'uncertain',
        message: `Monitor delivery is uncertain: a process holds the daemon socket ${socket} but did not answer. Run \`${doctor}\`.`,
      };
    }
    // A launched starter decides under the lock: the backoff in force may be
    // the one its own lateness caused.
    const { launchId } = options;
    if (launchId === undefined) {
      const backoff = backoffResult();
      if (backoff) return backoff;
    }

    const { lock } = startRecordPaths(socket);
    if (options.detach) {
      // A starter holding the lock is already starting the daemon.
      if (!acquireLock(lock, { maxAgeMs: SPAWN_LOCK_STALE_MS }))
        return pendingResult();
      const id = randomUUID();
      try {
        if (await deps.ping(socket)) {
          recordDaemonServing(socket, true);
          return { status: 'ready', started: false };
        }
        const now = deps.now();
        const record = readStartRecord(socket);
        // A launch in flight is not launched again. One that never reached
        // the lock in time failed to start: it counts toward the backoff.
        // A launch dated in the future means the clock stepped back: expired.
        const age = record.launch ? now - record.launch.at : undefined;
        if (age !== undefined && age >= 0 && age < LAUNCH_READY_MS)
          return pendingResult();
        if (record.launch) {
          const { launch, ...rest } = record;
          writeStartRecord(socket, rest);
          appendStartAttempt(socket, {
            at: now,
            pid: launch.pid,
            cliVersion: getCliVersion(),
            origin: 'hook',
            outcome: 'timed-out',
            ...(launch.id === undefined ? {} : { launchId: launch.id }),
          });
          const stalled = backoffResult(true);
          if (stalled) return stalled;
        }
        writeStartRecord(socket, {
          ...readStartRecord(socket),
          launch: { at: now, pid: process.pid, id },
        });
      } finally {
        releaseLock(lock);
      }
      // The detached child starts the daemon, or joins a start under way.
      options.detach(id);
      return pendingResult();
    }
    if (!acquireLock(lock, { maxAgeMs: SPAWN_LOCK_STALE_MS })) {
      // Another hook holds the lock. Wait for its daemon and never spawn
      // beside it. A launched starter has no host deadline and may be the
      // only one left to start the daemon, so it also waits for the lock.
      const deadline =
        deps.now() +
        (launchId === undefined
          ? (options.joinWaitMs ?? DAEMON_JOIN_WAIT_MS)
          : SPAWN_LOCK_STALE_MS);
      for (;;) {
        if (await deps.ping(socket)) return { status: 'ready', started: false };
        if (
          launchId !== undefined &&
          acquireLock(lock, { maxAgeMs: SPAWN_LOCK_STALE_MS })
        )
          break;
        if (deps.now() >= deadline) return pendingResult();
        await deps.sleep(150);
      }
    }
    try {
      // This starter reached the lock: any launch it answers is claimed.
      clearLaunch(socket);
      if (launchId !== undefined) retractLateLaunch(socket, launchId);
      if (await deps.ping(socket)) {
        recordDaemonServing(socket, true);
        return { status: 'ready', started: false };
      }
      const heldOff = backoffResult(true);
      if (heldOff) return heldOff;
      return await spawnAndWait(target, waitMs, deps, waitForDaemon, doctor);
    } finally {
      releaseLock(lock);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      status: 'uncertain',
      message: `Monitor delivery is uncertain: the daemon could not be checked or started (${detail}). Run \`${doctor}\`.`,
    };
  }
}

/**
 * Store a deadline capped after a clock step, so later hooks see one fixed end
 * rather than a fresh wait each time (002 §10.8). Only the spawn-lock holder
 * writes, so a concurrent attempt is never lost; without the lock this is
 * skipped and the next hook stores it.
 */
function saveClampedDeadline(
  socket: string,
  until: number,
  locked: boolean,
): void {
  const { lock } = startRecordPaths(socket);
  if (!locked && !acquireLock(lock, { maxAgeMs: SPAWN_LOCK_STALE_MS })) return;
  try {
    const record = readStartRecord(socket);
    const latest = record.attempts.at(-1);
    if (!latest || (latest.nextAttemptAt ?? Infinity) <= until) return;
    writeStartRecord(socket, {
      ...record,
      attempts: [
        ...record.attempts.slice(0, -1),
        { ...latest, nextAttemptAt: until },
      ],
    });
  } catch {
    /* The deadline is only an optimization; the cap still applies. */
  } finally {
    if (!locked) releaseLock(lock);
  }
}

/**
 * Note that a daemon is confirmed serving though this caller did not record a
 * start of it: earlier failures are no longer consecutive, and no launch is
 * outstanding. Writes only under the spawn lock; when another holds it, that
 * starter records its own outcome.
 * @internal
 */
export function recordDaemonServing(socket: string, locked = false): void {
  const stale = (record: StartRecord): boolean =>
    record.launch !== undefined || consecutiveFailures(record.attempts) > 0;
  const { lock } = startRecordPaths(socket);
  try {
    if (!stale(readStartRecord(socket))) return;
    if (!locked && !acquireLock(lock, { maxAgeMs: SPAWN_LOCK_STALE_MS }))
      return;
    try {
      const record = readStartRecord(socket);
      if (!stale(record)) return;
      const { launch: _launch, attempts, ...rest } = record;
      const latest = attempts.at(-1);
      writeStartRecord(socket, {
        ...rest,
        attempts:
          latest && consecutiveFailures(attempts) > 0
            ? [
                ...attempts.slice(0, -1),
                { ...latest, nextAttemptAt: undefined, served: true },
              ]
            : attempts,
      });
    } finally {
      if (!locked) releaseLock(lock);
    }
  } catch {
    /* A serving daemon is still a success; the next starter records it. */
  }
}

/**
 * Remove the timeout recorded against this starter's own launch: it arrived,
 * so it was slow, not failed. The spawn-lock holder calls this.
 */
function retractLateLaunch(socket: string, launchId: string): void {
  const record = readStartRecord(socket);
  const attempts = record.attempts.filter(
    (attempt) => attempt.launchId !== launchId,
  );
  if (attempts.length === record.attempts.length) return;
  writeStartRecord(socket, { ...record, attempts });
}

/** Drop the launch marker. The spawn-lock holder calls this. */
function clearLaunch(socket: string): void {
  const record = readStartRecord(socket);
  if (record.launch === undefined) return;
  const { launch: _launch, ...rest } = record;
  writeStartRecord(socket, rest);
}

function pendingResult(): DaemonStartResult {
  return {
    status: 'pending',
    message:
      'Monitor delivery is restarting: the daemon for this workspace is starting. Pending monitor events will be delivered on a later turn.',
  };
}

async function spawnAndWait(
  target: DaemonStartTarget,
  waitMs: number,
  deps: DaemonStartDeps,
  waitForDaemon: (budgetMs: number) => Promise<boolean>,
  doctor: string,
): Promise<DaemonStartResult> {
  const { socket } = target;
  const attempt = (
    outcome: StartAttempt['outcome'],
    exit?: { exitCode: number | null; signal: string | null },
  ): StartAttempt => ({
    at: deps.now(),
    pid: process.pid,
    cliVersion: getCliVersion(),
    origin: 'hook',
    outcome,
    ...(exit ?? {}),
  });

  let exited: { exitCode: number | null; signal: string | null } | undefined;
  const spawned = deps.spawn({
    workspacePath: target.workspacePath,
    socket,
    db: target.db,
    monitorsDir: target.monitorsDir,
    pollMs: 1_000,
    ...(target.reapAfterMs !== undefined
      ? { reapAfterMs: target.reapAfterMs }
      : {}),
    onSpawnError: () => {
      exited ??= { exitCode: null, signal: null };
    },
  });
  spawned.child.once('exit', (exitCode, signal) => {
    exited ??= { exitCode, signal };
  });

  // A daemon answering is ours only if our child is still running and the
  // daemon reports that child's pid.
  const answeredByOurChild = async (): Promise<boolean> => {
    if (exited || spawned.pid === undefined) return false;
    return (await deps.servingPid(socket)) === spawned.pid;
  };
  // A daemon that is not provably ours still ends the run of failures.
  const served = async (): Promise<DaemonStartResult> => {
    if (!(await answeredByOurChild())) {
      recordDaemonServing(socket, true);
      return { status: 'ready', started: false };
    }
    appendStartAttempt(socket, attempt('started'));
    return { status: 'ready', started: true };
  };

  const deadline = deps.now() + waitMs;
  for (;;) {
    // A daemon that is another starter's is contention, not a start of ours.
    if (await deps.ping(socket)) return served();
    if (exited) {
      // Losing the bind to a daemon that is still coming up is contention.
      if (await deps.socketAccepts(socket)) {
        if (await waitForDaemon(DAEMON_JOIN_WAIT_MS)) {
          recordDaemonServing(socket, true);
          return { status: 'ready', started: false };
        }
        return {
          status: 'uncertain',
          message: `Monitor delivery is uncertain: another daemon holds ${socket} and has not answered yet. Run \`${doctor}\` if this persists.`,
        };
      }
      const failed = attempt('failed', exited);
      appendStartAttempt(socket, failed);
      return {
        status: 'failed',
        message: `Monitor delivery is down: the daemon ${describeExit(failed)} before it was ready. Run \`${doctor}\` to see why.`,
      };
    }
    if (deps.now() >= deadline) break;
    await deps.sleep(150);
  }
  // A last look covers a daemon that answered as the budget ran out.
  if (await waitForDaemon(0)) return served();
  appendStartAttempt(socket, attempt('timed-out'));
  return {
    status: 'uncertain',
    message: `Monitor delivery is uncertain: a daemon was started but did not answer within ${String(waitMs / 1000)}s; it may still be starting. Run \`${doctor}\` if this persists.`,
  };
}
