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
import { readFileSync } from 'node:fs';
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
});
const recordSchema = z.object({
  version: z.literal(1),
  attempts: z.array(attemptSchema),
});

/** One start attempt. @internal */
export type StartAttempt = z.infer<typeof attemptSchema>;

/** Paths of the spawn lock and start-attempt record for an endpoint. @internal */
export function startRecordPaths(socket: string): {
  lock: string;
  record: string;
} {
  return { lock: `${socket}.spawn.lock.d`, record: `${socket}.starts.json` };
}

/** Read the attempts, oldest first. A missing or unreadable record is empty. @internal */
export function readStartAttempts(socket: string): StartAttempt[] {
  try {
    const text = readFileSync(startRecordPaths(socket).record, 'utf8');
    return recordSchema.parse(JSON.parse(text)).attempts;
  } catch {
    return [];
  }
}

function appendStartAttempt(socket: string, attempt: StartAttempt): void {
  const attempts = [...readStartAttempts(socket), attempt].slice(
    -START_RECORD_LIMIT,
  );
  writePrivateFileAtomic(
    startRecordPaths(socket).record,
    `${JSON.stringify({ version: 1, attempts }, null, 2)}\n`,
  );
}

/** The backoff in force after consecutive failed attempts, if any. @internal */
export function startBackoff(
  attempts: readonly StartAttempt[],
  now = Date.now(),
): { failures: number; until: number } | undefined {
  let failures = 0;
  for (let index = attempts.length - 1; index >= 0; index--) {
    if (attempts[index]?.outcome === 'started') break;
    failures++;
  }
  const latest = attempts.at(-1);
  if (failures === 0 || !latest) return undefined;
  const delay = Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
  // A clock stepped back cannot hold restarts off for longer than the cap.
  const until = Math.min(latest.at + delay, now + BACKOFF_MAX_MS);
  return until > now ? { failures, until } : undefined;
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
  const q = shellSingleQuote;
  const envDb = process.env['AGENTMONITORS_DB'];
  const restartDb = envDb === undefined || envDb === '' ? db : envDb;
  return {
    refused:
      `Monitor delivery is down: no daemon answers at ${socket}. This workspace uses a custom daemon endpoint, so it is not restarted automatically. ` +
      `Run \`AGENTMONITORS_DB=${q(restartDb)} agentmonitors daemon run --detach --workspace ${q(workspacePath)} --socket ${q(socket)} ${q(target.monitorsDir)}\` to restart it.`,
  };
}

/** Test seams for the start-or-join path. @internal */
export interface DaemonStartDeps {
  ping(socket: string): Promise<boolean>;
  socketAccepts(socket: string): Promise<boolean>;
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
  detach?: () => void;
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
  const backoffResult = (): DaemonStartResult | undefined => {
    const backoff = startBackoff(readStartAttempts(socket), deps.now());
    if (!backoff) return undefined;
    return {
      status: 'backoff',
      message:
        `Monitor delivery is down: the daemon failed to start ${String(backoff.failures)} time(s) in a row, ` +
        `so automatic starts are paused until ${new Date(backoff.until).toISOString()}. Run \`${doctor}\` to see why.`,
    };
  };

  try {
    // Something holds the socket but did not answer the hook's ping: a busy
    // or wedged daemon. Starting another would only fail to bind.
    if (await deps.socketAccepts(socket)) {
      // A daemon another hook just started accepts before it answers; ask
      // once more before calling it wedged.
      if (await deps.ping(socket)) return { status: 'ready', started: false };
      return {
        status: 'uncertain',
        message: `Monitor delivery is uncertain: a process holds the daemon socket ${socket} but did not answer. Run \`${doctor}\`.`,
      };
    }
    const backoff = backoffResult();
    if (backoff) return backoff;

    const { lock } = startRecordPaths(socket);
    ensureSocketDir(socket);
    if (options.detach) {
      // The detached child starts the daemon, or joins a start under way.
      options.detach();
      return pendingResult();
    }
    if (!acquireLock(lock, { maxAgeMs: SPAWN_LOCK_STALE_MS })) {
      // Another hook is starting this daemon. Wait briefly, never spawn.
      if (await waitForDaemon(options.joinWaitMs ?? DAEMON_JOIN_WAIT_MS))
        return { status: 'ready', started: false };
      return pendingResult();
    }
    try {
      if (await deps.ping(socket)) return { status: 'ready', started: false };
      const heldOff = backoffResult();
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

  const deadline = deps.now() + waitMs;
  for (;;) {
    if (await deps.ping(socket)) {
      appendStartAttempt(socket, attempt('started'));
      return { status: 'ready', started: true };
    }
    if (exited) {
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
  if (await waitForDaemon(0)) {
    appendStartAttempt(socket, attempt('started'));
    return { status: 'ready', started: true };
  }
  appendStartAttempt(socket, attempt('timed-out'));
  return {
    status: 'uncertain',
    message: `Monitor delivery is uncertain: a daemon was started but did not answer within ${String(waitMs / 1000)}s; it may still be starting. Run \`${doctor}\` if this persists.`,
  };
}
