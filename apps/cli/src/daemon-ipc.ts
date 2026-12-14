/** Local daemon transport: bounded request admission, dispatch, and connection lifecycle. */
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  type BigIntStats,
  type Stats,
  unlinkSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {
  isErrnoException,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readProcessStartIdentity,
  restrictExistingPathMode,
  restrictSocketMode,
  withRestrictedUmask,
} from '@agentmonitors/core';
import type { AgentMonitorRuntime } from '@agentmonitors/core';
import { z } from 'zod';
import { hookDeadlineSignal } from './codex-hook-deadline.js';
import { writeCodexDiagnostic } from './codex-hook-diagnostics.js';
import {
  INPUT_LIMIT_ERROR_CODE,
  MAX_DAEMON_REQUEST_BYTES,
  requestInputLimitViolation,
} from './input-limits.js';
import { resolveDbPath } from './db-path.js';
import {
  daemonMethods,
  decodeDaemonReply,
  isDaemonMethod,
  type DaemonMethod,
  type DaemonObservationLoop,
  type DaemonParams,
  type DaemonResult,
} from './daemon-methods.js';
import { resolveDataRoot, resolvePathIdentity } from './workspace-paths.js';
import type { DaemonEndpoint } from './workspace-daemon-record.js';

export type { DaemonStatusResult } from './daemon-replies.js';

/** Socket arguments above this length are redirected to a shorter path. @internal */
export const MAX_UNIX_SOCKET_PATH_LENGTH = 100;

const daemonResponseSchema = z.object({
  id: z.string(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  // Optional machine-distinguishable error code (issue #382). Additive: an
  // older client's schema simply ignores an unrecognized field, so a NEW
  // daemon emitting this never breaks an OLD client. See
  // `UNSUPPORTED_REQUEST_ERROR_CODE` and `DaemonUnsupportedRequestError`.
  code: z.string().optional(),
});
const daemonRequestSchema = z.object({
  id: z.string(),
  method: z.custom<DaemonMethod>(isDaemonMethod),
  params: z.record(z.string(), z.unknown()),
});

type DaemonRequest = z.output<typeof daemonRequestSchema>;

interface DaemonResponse {
  id: string;
  result?: unknown;
  error?: string;
  /** See {@link DaemonUnsupportedRequestError} for what this signals. */
  code?: string;
}

export interface DaemonServerOptions {
  runtime: AgentMonitorRuntime;
  /** Startup database locator of this runtime, once known by its owner. */
  dbPath?: string;
  endpoint?: DaemonEndpoint;
  /** Built CLI entry for fixtures that start this server in the test process. @internal */
  startupCliPathForTest?: string;
  socketPath: string;
  onStop?: () => void;
  /** The daemon loop already holds admission from before opening the database. */
  admitted?: boolean;
  /** Runs synchronously under admission immediately before publication. */
  beforePublish?: () => void;
  /** Startup configuration of the loop that acquires observations. */
  observationLoop?: DaemonObservationLoop;
  /** Read daemon-local Codex verification state for the report's active lead sessions. */
  codexDeliveryStatus?: (
    session: import('@agentmonitors/core').AgentSessionRecord,
  ) => import('./codex-delivery.js').CodexSessionDeliveryStatus;
  /**
   * The `--reap-after-ms` value THIS daemon process is actually running with
   * (0 = disabled). Echoed back on `status` (see {@link DaemonStatusResult})
   * purely so a caller can confirm the flag it passed reached the running
   * daemon without waiting out the idle window (issue #389 review finding 4),
   * and so a `--detach` race can report the SURVIVING daemon's real setting
   * (finding 1). CLI-layer bookkeeping only — the runtime itself has no
   * concept of a reap window.
   */
  reapAfterMs?: number;
}

/**
 * Thrown by {@link callDaemon} when no reply came back from the daemon — the
 * socket was absent/refused, the connection dropped, or the request timed out.
 *
 * This is deliberately distinct from a plain `Error` carrying a daemon-side
 * application error (one the daemon answered with via `response.error`). Callers
 * that have a "daemon unavailable" fallback (e.g. `monitor explain`) must only
 * fall back on this class — falling back on an application error would mask the
 * real failure and misreport it as "daemon not running" (issue #94 review,
 * comment 3408123745).
 *
 * {@link DaemonConnectionError.requestSent} says which side of the request the
 * failure fell on. A read-only fallback may ignore it; a caller that would
 * otherwise *write* in-process must not when it is `true`, because a daemon
 * that accepted the request may already have applied it.
 */
export class DaemonConnectionError extends Error {
  override readonly name = 'DaemonConnectionError';
  /**
   * `false` when the connection itself failed (no socket, refused, or never
   * connected before the timeout): no daemon received the request. `true`
   * once the request was written to a connected daemon and then no reply
   * arrived (timeout, error or close): the daemon may have acted on it, so
   * its outcome is unknown.
   */
  readonly requestSent: boolean;
  constructor(
    message: string,
    readonly cause?: unknown,
    requestSent = false,
    /** The resolved target of this attempt, independent of later workspace edits. */
    readonly socketPath?: string,
  ) {
    super(message);
    this.requestSent = requestSent;
  }
}

/**
 * The `id` a daemon uses when it could not parse or validate a request at all
 * (malformed JSON, or a shape `daemonRequestSchema` rejects — e.g. an unknown
 * `method`) — never a real request's id, so it never collides with a genuine
 * per-request response.
 */
const UNPARSEABLE_REQUEST_ID = 'invalid';

/**
 * The exact `error` message a daemon has used for the `id: 'invalid'`
 * sentinel since the socket protocol became public (see the `catch` in
 * {@link createDaemonServer}'s request handler). A **new** build must keep
 * emitting this text verbatim: a still-running **older** daemon (long-lived,
 * auto-booted, no version handshake) that predates {@link
 * UNSUPPORTED_REQUEST_ERROR_CODE} can only ever produce this exact
 * id+message pair, so {@link callDaemon} matches on it to recognize "the
 * daemon rejected this as unsupported" from an old peer (issue #382) — as
 * opposed to a genuine daemon-side application error, which always uses a
 * request's real id.
 */
const LEGACY_UNPARSEABLE_REQUEST_MESSAGE = 'Invalid JSON request.';

/**
 * Machine-distinguishable `code` a daemon attaches (in addition to the
 * legacy `id`/`error` pair above, unchanged) to an unparseable-request
 * response going forward (issue #382). Preferred over string-matching
 * {@link LEGACY_UNPARSEABLE_REQUEST_MESSAGE} because it does not depend on
 * the human-readable message staying byte-for-byte stable across future
 * daemon builds; the legacy match remains only to recognize a daemon old
 * enough to predate this field.
 */
const UNSUPPORTED_REQUEST_ERROR_CODE = 'unsupported_request';

/**
 * Thrown by {@link callDaemon} when the daemon answered — it was reachable —
 * but rejected the request outright as one it does not understand: either an
 * older daemon build (missing a method the client's schema knows about, e.g.
 * `doctor.report` added after that build shipped — issue #382) or, going
 * forward, a daemon that flags the rejection with {@link
 * UNSUPPORTED_REQUEST_ERROR_CODE}.
 *
 * Deliberately distinct from both {@link DaemonConnectionError} (the daemon
 * could not be *reached* at all) and a plain `Error` carrying a genuine
 * daemon-side application error (`response.error` for a real request id) —
 * conflating "reached an incompatible daemon" with either of those would
 * either mask a real unreachable-daemon diagnosis or make a caller's
 * "fall back and keep going" guard swallow an actual application bug.
 */
export class DaemonUnsupportedRequestError extends Error {
  override readonly name = 'DaemonUnsupportedRequestError';
}

/**
 * True when `response` is the sentinel a daemon sends for a request it could
 * not parse/validate at all — either the long-standing legacy id+message pair
 * (an old daemon, issue #382) or the newer explicit `code` (a current
 * daemon). Matched precisely (never a substring/prefix check) so a genuine
 * daemon-side application error that merely happens to reuse the word
 * "invalid" is never misclassified as this sentinel.
 */
function isUnsupportedRequestResponse(response: {
  id: string;
  error?: string | undefined;
  code?: string | undefined;
}): boolean {
  if (response.code === UNSUPPORTED_REQUEST_ERROR_CODE) return true;
  return (
    response.id === UNPARSEABLE_REQUEST_ID &&
    response.error === LEGACY_UNPARSEABLE_REQUEST_MESSAGE
  );
}

function socketBaseDir(): string {
  const dbPath = resolveDbPath();
  if (dbPath === ':memory:') {
    // Mirror the canonical XDG-aware data root (`workspace-paths.ts`) so a
    // caller who relocates their data via `XDG_DATA_HOME` gets a consistent
    // default socket location (and so tests can isolate this path) — imported
    // rather than re-derived, so this and the transport registry can never
    // silently diverge from each other.
    return path.join(resolveDataRoot(), 'agentmonitors');
  }
  return path.dirname(dbPath);
}

/**
 * Base directory for the long-socket-path fallback. `/tmp` is used (not
 * `os.tmpdir()`) deliberately: the fallback exists precisely because a socket
 * path exceeded the ~100-char AF_UNIX limit, and on macOS `os.tmpdir()` is a
 * deep per-user path (`/var/folders/.../T`, ~48 chars) that would push the
 * substituted socket back over the limit. `/tmp` is short and present on every
 * POSIX host; privacy comes from the owner-only per-uid subdirectory below, not
 * from the shared base.
 */
const SOCKET_FALLBACK_BASE = '/tmp';

/**
 * Owner-private directory that holds the long-socket-path fallback socket
 * (issue #292). The pre-#292 fallback placed a predictable socket directly under
 * a world-writable `/tmp`, where any local user could connect to the
 * unauthenticated daemon. Instead we key an owner-only (`0700`) directory by the
 * current uid, so the socket lives inside a directory other users cannot
 * traverse. The directory itself is created/verified (and ownership-checked) at
 * bind time by {@link ensureSocketDir}; this helper only computes its path.
 */
function socketFallbackDir(): string {
  const uid = process.getuid?.() ?? 0;
  return path.join(SOCKET_FALLBACK_BASE, `agentmonitors-${String(uid)}`);
}

/**
 * Self-contained `node -e` connect probe used by {@link legacyDaemonIsLive}.
 * Connects to the socket given as `argv[1]`; exits `0` if a listener answered,
 * `1` on refusal/timeout. Kept dependency-free so it runs identically whether
 * the CLI is the bundled `dist/index.cjs` or the vitest-loaded source.
 */
const SYNC_SOCKET_PROBE_SCRIPT = [
  'const net=require("node:net");',
  'const sock=net.connect(process.argv[1]);',
  'const done=(code)=>{try{sock.destroy()}catch{}process.exit(code)};',
  'sock.once("connect",()=>done(0));',
  'sock.once("error",()=>done(1));',
  'sock.setTimeout(Number(process.argv[2])||400,()=>done(1));',
].join('');

/**
 * Synchronously decide whether a live daemon is still listening at the *legacy*
 * long-socket-path fallback (`/tmp/agentmonitors-<hash>.sock`, the pre-#292
 * location). {@link resolveSocketPath} is synchronous and called from many call
 * sites, so this probe must be synchronous too; Node has no synchronous socket
 * `connect`, so we run the same connect/answer test {@link probeSocket} performs
 * asynchronously via a short-lived `node -e` subprocess (`spawnSync`).
 *
 * Guarded by an existence check so the steady state — no legacy socket file —
 * never spawns anything. A subprocess is only launched during the migration
 * window, when a pre-upgrade daemon (or a stale socket file it left) is still
 * present.
 */
function legacyDaemonIsLive(legacyPath: string): boolean {
  if (!existsSync(legacyPath)) return false;
  const result = spawnSync(
    process.execPath,
    ['-e', SYNC_SOCKET_PROBE_SCRIPT, legacyPath, '400'],
    { timeout: 1_500, stdio: 'ignore' },
  );
  return result.status === 0;
}

export interface ResolveSocketPathOptions {
  /**
   * Set by a caller when `overridePath` came from a `--socket` flag the user
   * typed explicitly on the command line — as opposed to `AGENTMONITORS_SOCKET`,
   * a `.claude/agentmonitors.local.md`-derived value, or the computed default.
   *
   * When `true` and the resolved candidate exceeds
   * {@link MAX_UNIX_SOCKET_PATH_LENGTH}, a warning naming the requested path,
   * the limit, and the substituted path is printed to stderr before the hash
   * fallback is returned (issue #337) — an explicit request silently landing
   * on a different socket is a correctness trap, not just a length quirk.
   * Non-explicit candidates (env var, local-state, default) keep hashing
   * silently, as before.
   */
  explicit?: boolean;
}

export function resolveSocketPath(
  overridePath?: string,
  options: ResolveSocketPathOptions = {},
): string {
  const candidate =
    overridePath ??
    process.env['AGENTMONITORS_SOCKET'] ??
    path.join(socketBaseDir(), 'agentmonitors.sock');

  if (candidate.length <= MAX_UNIX_SOCKET_PATH_LENGTH) {
    return candidate;
  }

  const hash = createHash('sha256')
    .update(candidate)
    .digest('hex')
    .slice(0, 16);
  // Owner-private per-uid directory rather than a predictable, shared
  // `/tmp/agentmonitors-<hash>.sock` (issue #292). The containing directory is
  // created owner-only at bind time so other local users cannot reach the
  // socket even though the file itself lands in a shared temp root.
  const substituted = path.join(
    socketFallbackDir(),
    `agentmonitors-${hash}.sock`,
  );

  // Split-brain migration guard (issue #292 review): the fallback location moved
  // from `/tmp/agentmonitors-<hash>.sock` to the per-uid path above. A daemon
  // started by a *pre-upgrade* build is still listening at the legacy path; if
  // upgraded clients unconditionally resolved to the new path they would
  // lazy-boot a SECOND daemon on the same database (the startup lock is keyed by
  // socket path, so it cannot serialize across the two paths). So: if a live
  // daemon still answers at the legacy path, keep talking to it; otherwise use
  // the new per-uid path. A daemon only ever *binds* the new path — a live
  // legacy daemon makes `daemon run` observe "already running", so no second
  // bind happens — which is why one restart of the legacy daemon completes the
  // migration (spec 002 §10.3).
  const legacy = path.join(SOCKET_FALLBACK_BASE, `agentmonitors-${hash}.sock`);
  const resolved = legacyDaemonIsLive(legacy) ? legacy : substituted;

  if (options.explicit && overridePath !== undefined) {
    const warning = `Warning: --socket path "${overridePath}" is ${String(overridePath.length)} characters, which exceeds the ${String(MAX_UNIX_SOCKET_PATH_LENGTH)}-character AF_UNIX socket path limit. Falling back to ${resolved}.\n`;
    if (hookDeadlineSignal()) writeCodexDiagnostic(warning);
    else process.stderr.write(warning);
  }

  return resolved;
}

function cleanupSocket(socketPath: string): void {
  try {
    rmSync(socketPath);
  } catch (error) {
    const code = isErrnoException(error) ? String(error.code) : '';
    if (code !== 'ENOENT') throw error;
  }
}

function isReplaceableSocketEntry(entry: BigIntStats): boolean {
  // A caller may leave an empty placeholder at its configured socket path.
  const uid = process.getuid?.();
  return (
    entry.isSocket() ||
    (uid !== undefined &&
      entry.uid === BigInt(uid) &&
      entry.isFile() &&
      entry.size === 0n &&
      entry.nlink === 1n)
  );
}

/** Identity of the published socket, including a stale file after abrupt exit. */
export function socketFileIdentity(socketPath: string): string | undefined {
  try {
    const value = lstatSync(socketPath, { bigint: true });
    return value.isSocket()
      ? `${String(value.dev)}:${String(value.ino)}:${String(value.birthtimeNs)}`
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Attempt a short-lived connect to socketPath. Returns true if something
 * answered (a real daemon is running), false if the socket is stale / absent.
 *
 * Used by listen() to distinguish a live EADDRINUSE from a stale one so we
 * only unlink when nothing is actually listening (no-clobber invariant).
 */
export function probeSocket(
  socketPath: string,
  timeoutMs = 500,
): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    const signal = hookDeadlineSignal();
    let settled = false;
    const done = (result: boolean) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      sock.removeAllListeners();
      sock.setTimeout(0);
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve(result);
    };
    const abort = (): void => {
      done(false);
    };
    if (signal?.aborted) {
      done(false);
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    sock.setTimeout(timeoutMs, () => {
      done(true);
    });
    sock.on('connect', () => {
      done(true);
    });
    sock.on('error', (error: NodeJS.ErrnoException) => {
      done(error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED');
    });
    sock.connect(socketPath);
  });
}

// ---------------------------------------------------------------------------
// Owner-only admission locks for startup and short coordination writes.
// ---------------------------------------------------------------------------

/** Directory beside the endpoint containing the current owner's claim. @internal */
export function lockPath(socketPath: string): string {
  return `${socketPath}.lock.d`;
}

const ownedLocks = new Map<string, string>();
let ownStart: string | undefined;

/** Atomically publish a nonempty lock so a stale reaper cannot remove a new owner. @internal */
export function acquireStartupLock(socketPath: string): boolean {
  const lock = lockPath(socketPath);
  ownStart ??= readProcessStartIdentity(process.pid) ?? undefined;
  if (!ownStart) throw new Error('Could not identify the startup lock owner.');
  const identity = Buffer.from(ownStart).toString('base64url');
  const owner = `owner-${String(process.pid)}-${randomUUID()}-${identity}`;
  const staging = mkdtempSync(`${lock}.new-`);
  try {
    writeFileSync(path.join(staging, owner), '', { mode: PRIVATE_FILE_MODE });
    const publish = (): boolean => {
      try {
        renameSync(staging, lock);
        ownedLocks.set(lock, owner);
        return true;
      } catch (error) {
        if (
          isErrnoException(error) &&
          ['EEXIST', 'ENOTEMPTY'].includes(error.code ?? '')
        )
          return false;
        throw error;
      }
    };
    if (publish()) return true;
    let entries: string[];
    try {
      entries = readdirSync(lock);
    } catch {
      return false;
    }
    if (entries.length !== 1) return false;
    const entry = entries[0];
    if (!entry) return false;
    const match = /^owner-(\d+)-[a-f0-9-]{36}(?:-([\w-]+))?$/.exec(entry);
    let pid = Number(match?.[1]);
    if (entry === 'pid') {
      try {
        pid = Number(readFileSync(path.join(lock, entry), 'utf8'));
      } catch {
        return false;
      }
    }
    if (Number.isSafeInteger(pid) && pid > 0) {
      const identity = match?.[2];
      const start = readProcessStartIdentity(pid);
      if (start === undefined || (start !== null && !identity))
        throw Object.assign(
          new Error(
            'EADDRINUSE: startup lock owner identity could not be verified',
          ),
          { code: 'EADDRINUSE' },
        );
      if (identity && start === Buffer.from(identity, 'base64url').toString())
        return false;
    } else if (entry !== 'pid') return false;
    const ownerFile = path.join(lock, entry);
    try {
      const [name, dev, ino] = readFileSync(ownerFile, 'utf8').split(':');
      if (match && name && /^\.[a-f0-9]{2,19}$/.test(name)) {
        const privatePath = path.join(path.dirname(socketPath), name);
        const inode = lstatSync(privatePath, { bigint: true });
        if (
          inode.isSocket() &&
          String(inode.dev) === dev &&
          String(inode.ino) === ino
        )
          unlinkSync(privatePath);
      }
    } catch {
      // No private socket was bound, or the runtime already removed it.
    }
    try {
      unlinkSync(ownerFile);
    } catch {
      return false;
    }
    // The directory is now empty. rename refuses any new nonempty directory.
    return publish();
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Check that the recorded owner still has a process. @internal */
export function daemonProcessAlive(pid: number, start?: string): boolean {
  const current = readProcessStartIdentity(pid);
  return (
    current === undefined ||
    (current !== null && (start === undefined || current === start))
  );
}

/** Release only this process's claim. @internal */
export function releaseStartupLock(socketPath: string): void {
  const lock = lockPath(socketPath);
  const owner = ownedLocks.get(lock);
  if (!owner) return;
  ownedLocks.delete(lock);
  try {
    unlinkSync(path.join(lock, owner));
    rmdirSync(lock);
  } catch {
    // Another caller can already have atomically replaced the empty directory.
  }
}

/**
 * Ensure the directory that will contain `socketPath` exists before the daemon
 * binds, owner-only for any directory we own (issue #292).
 *
 * The long-socket-path fallback directory lives under a world-writable temp
 * root, so it is created strictly: atomic `mkdir` with mode, and a refusal to
 * bind inside a symlink or another user's directory a hostile peer could have
 * planted to intercept the unauthenticated socket.
 *
 * The Agent-Monitors-owned **default** socket directory (`socketBaseDir()` — the
 * per-workspace data directory, or `~/.local/share/agentmonitors` for a
 * `:memory:` database) is created owner-only *and* tightened when it already
 * exists with a looser mode. On-disk databases already tighten this directory at
 * `createDb` → `ensurePrivateDir`, but a `:memory:` database has no such call
 * site — so without this, a pre-existing world-readable default socket directory
 * would never be tightened (issue #292 review), a hole in spec 002 §3.1's "each
 * startup re-applies" rule that also underwrites the socket TOCTOU mitigation
 * (the owner-only parent directory is the load-bearing guard). Tightening is
 * best-effort — {@link restrictExistingPathMode} warns and continues if the
 * directory is not ours to chmod.
 *
 * Any *other* socket directory — a user-chosen or shared location supplied via
 * an explicit `--socket /tmp/x.sock` or `AGENTMONITORS_SOCKET` — is only
 * `mkdir`'d owner-only when missing; we deliberately never chmod a pre-existing
 * one, because silently tightening (or, as root, `chmod`-ing) someone else's or
 * a system directory would be wrong.
 */
export function ensureSocketDir(socketPath: string): void {
  const dir = path.dirname(socketPath);
  if (dir === socketFallbackDir()) {
    ensureOwnerPrivateTmpDir(dir);
    return;
  }
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  // Tighten only the Agent-Monitors-owned default socket directory when it
  // already exists; a user-chosen/shared directory keeps its mode.
  if (dir === socketBaseDir()) {
    restrictExistingPathMode(dir, PRIVATE_DIR_MODE);
  }
}

/**
 * Create-or-verify an owner-only directory in a potentially shared temp root.
 * `mkdir` with an explicit mode is atomic; if the directory already exists we
 * refuse it unless it is a real (non-symlink) directory we own, then tighten it
 * to `0700`. Throws (fails closed) rather than binding the socket inside a
 * directory another user controls.
 */
function ensureOwnerPrivateTmpDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: PRIVATE_DIR_MODE });
    return;
  } catch (err) {
    if (!isErrnoException(err) || err.code !== 'EEXIST') throw err;
  }

  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (err) {
    // TOCTOU: the directory vanished between our EEXIST and this lstat. Re-create
    // it owner-only; if that races again we fail closed (throw) rather than bind
    // inside a directory we could not verify.
    if (isErrnoException(err) && err.code === 'ENOENT') {
      mkdirSync(dir, { mode: PRIVATE_DIR_MODE });
      return;
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(
      `Refusing to use socket directory ${dir}: it is not a real directory owned by this user.`,
    );
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(
      `Refusing to use socket directory ${dir}: owned by uid ${String(stat.uid)}, not ${String(uid)}.`,
    );
  }
  // Owned by us but possibly created with a looser mode — tighten it.
  restrictExistingPathMode(dir, PRIVATE_DIR_MODE);
}

export function createDaemonServer({
  runtime,
  dbPath,
  endpoint,
  startupCliPathForTest,
  socketPath,
  onStop,
  reapAfterMs,
  observationLoop,
  codexDeliveryStatus,
  admitted = false,
  beforePublish,
}: DaemonServerOptions): {
  listen(): Promise<void>;
  close(): Promise<void>;
} {
  ensureSocketDir(socketPath);
  const dataRoot = resolvePathIdentity(resolveDataRoot());
  const testStartupEntry = startupCliPathForTest
    ? resolvePathIdentity(startupCliPathForTest)
    : undefined;

  let closing: Promise<void> | undefined;
  let bound: { dev: bigint; ino: bigint } | undefined;
  let servingEndpoint = endpoint;
  let locked = false;
  const removeBoundSocket = () => {
    try {
      const current = lstatSync(socketPath, { bigint: true });
      if (current.dev === bound?.dev && current.ino === bound.ino)
        cleanupSocket(socketPath);
    } catch (error) {
      if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
    }
  };
  const close = (): Promise<void> => {
    closing ??= new Promise<void>((resolve, reject) => {
      let cleanupError: Error | undefined;
      try {
        removeBoundSocket();
      } catch (error) {
        cleanupError =
          error instanceof Error ? error : new Error(String(error));
      }
      server.close((error) => {
        if (locked) {
          releaseStartupLock(socketPath);
          locked = false;
        }
        if (cleanupError) reject(cleanupError);
        else if (
          error &&
          (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
        )
          reject(error);
        else resolve();
      });
    });
    return closing;
  };
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let byteLength = 0;
    // One connection admits one request, even when more frames arrive while
    // asynchronous dispatch is in flight. Rejection cannot dispatch a suffix.
    let admitted = false;

    const respond = (payload: DaemonResponse) => {
      admitted = true;
      buffer = Buffer.alloc(0);
      socket.end(`${JSON.stringify(payload)}\n`);
    };

    // A peer may disconnect after rejection. Its reset is connection-local,
    // never an uncaught error that terminates unrelated sessions' daemon.
    socket.on('error', () => {
      admitted = true;
      buffer = Buffer.alloc(0);
    });
    socket.on('data', (chunk: Buffer) => {
      if (admitted) {
        return;
      }
      const newline = chunk.indexOf(0x0a);
      const part = newline === -1 ? chunk : chunk.subarray(0, newline);
      if (byteLength + part.length > MAX_DAEMON_REQUEST_BYTES) {
        respond({
          id: UNPARSEABLE_REQUEST_ID,
          code: INPUT_LIMIT_ERROR_CODE,
          error: `Request must be at most ${String(MAX_DAEMON_REQUEST_BYTES)} bytes`,
        });
        return;
      }
      // Grow a single bounded allocation. Retaining one Buffer per chunk
      // would let tiny fragments amplify memory beyond the byte budget.
      const needed = byteLength + part.length;
      if (needed > buffer.length) {
        const capacity = Math.min(
          MAX_DAEMON_REQUEST_BYTES,
          Math.max(needed, buffer.length * 2, 4096),
        );
        const grown = Buffer.allocUnsafe(capacity);
        buffer.copy(grown, 0, 0, byteLength);
        buffer = grown;
      }
      part.copy(buffer, byteLength);
      byteLength = needed;
      if (newline === -1) return;
      admitted = true;
      const raw = buffer.subarray(0, byteLength).toString('utf8');
      buffer = Buffer.alloc(0);

      let request: DaemonRequest;
      try {
        const decoded: unknown = JSON.parse(raw);
        const violation = requestInputLimitViolation(decoded);
        if (violation) {
          const id =
            decoded !== null &&
            typeof decoded === 'object' &&
            // Only the sender's own id can correlate an admission response.
            Object.hasOwn(decoded, 'id') &&
            'id' in decoded &&
            typeof decoded.id === 'string'
              ? decoded.id
              : UNPARSEABLE_REQUEST_ID;
          respond({ id, code: INPUT_LIMIT_ERROR_CODE, error: violation });
          return;
        }
        request = daemonRequestSchema.parse(decoded);
      } catch {
        // Preserve legacy invalid-request diagnostics for existing clients;
        // admission failures above have their own stable machine code.
        respond({
          id: UNPARSEABLE_REQUEST_ID,
          error: LEGACY_UNPARSEABLE_REQUEST_MESSAGE,
          code: UNSUPPORTED_REQUEST_ERROR_CODE,
        });
        return;
      }

      const stop = () => {
        onStop?.();
        // Let the stop reply flush before draining existing clients.
        setImmediate(() => void close().catch(() => undefined));
      };

      // Dispatch validates params synchronously (Zod `.parse()` can
      // throw before any Promise is returned). Wrapping the call in
      // `Promise.resolve().then(...)` converts such a synchronous throw into a
      // rejection the `.catch` below turns into an error *response* — otherwise
      // it would propagate out of this socket 'data' handler and kill the whole
      // daemon process (issue #292 review). One bad request must never take the
      // daemon down.
      void Promise.resolve()
        .then(() =>
          daemonMethods[request.method].dispatch(request.params, {
            runtime,
            dbPath,
            endpoint: servingEndpoint,
            dataRoot,
            startupCliPathForTest: testStartupEntry,
            stop,
            reapAfterMs: reapAfterMs ?? 0,
            observationLoop,
            codexDeliveryStatus,
          }),
        )
        .then((result) => {
          respond({ id: request.id, result });
        })
        .catch((error: unknown) => {
          const message =
            error instanceof Error ? error.message : String(error);
          respond({ id: request.id, error: message });
        });
    });
  });

  return {
    async listen() {
      if (!admitted) locked = acquireStartupLock(socketPath);
      if (!admitted && !locked)
        throw Object.assign(
          new Error('EADDRINUSE: startup lock held by peer'),
          {
            code: 'EADDRINUSE',
          },
        );
      // Node removes the pathname supplied to listen() on close. Bind under a
      // private sibling name and publish the inode at the advertised path so
      // native cleanup cannot unlink a replacement's public endpoint.
      let privatePath: string | undefined;
      try {
        const inspectSocket = () => {
          try {
            return lstatSync(socketPath, { bigint: true });
          } catch (error) {
            if (!(isErrnoException(error) && error.code === 'ENOENT'))
              throw error;
            return undefined;
          }
        };
        const inspected = inspectSocket();
        if (await probeSocket(socketPath))
          throw Object.assign(new Error(`EADDRINUSE: ${socketPath}`), {
            code: 'EADDRINUSE',
          });
        const stale = inspectSocket();
        if (stale) {
          if (
            stale.dev !== inspected?.dev ||
            stale.ino !== inspected.ino ||
            stale.birthtimeNs !== inspected.birthtimeNs ||
            !isReplaceableSocketEntry(stale)
          )
            throw new Error(
              `Socket path changed or is occupied: ${socketPath}`,
            );
        }
        const dir = path.dirname(socketPath);
        // The advertised name is already bounded. Reserve room for a sibling
        // even when the caller used most of the Unix address for the directory.
        const nameLength = Math.max(
          3,
          Math.min(20, 103 - Buffer.byteLength(dir) - 1),
        );
        do {
          privatePath = path.join(
            dir,
            `.${randomUUID()
              .replaceAll('-', '')
              .slice(0, nameLength - 1)}`,
          );
        } while (existsSync(privatePath) || privatePath === socketPath);
        const relative = path.relative(process.cwd(), privatePath);
        const listeningAt =
          relative.startsWith('..') || relative.length + 2 >= privatePath.length
            ? privatePath
            : `.${path.sep}${relative}`;
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          withRestrictedUmask(() => {
            server.listen(listeningAt, () => {
              server.off('error', reject);
              resolve();
            });
          });
        });
        restrictSocketMode(privatePath);
        bound = lstatSync(privatePath, { bigint: true });
        const owner = ownedLocks.get(lockPath(socketPath));
        if (owner) {
          const { dev, ino } = bound;
          writeFileSync(
            path.join(lockPath(socketPath), owner),
            [path.basename(privatePath), String(dev), String(ino)].join(':'),
          );
        }
        // link() refuses to replace a pathname created since the probe.
        beforePublish?.();
        const current = inspectSocket();
        if (current) {
          if (
            !isReplaceableSocketEntry(current) ||
            current.dev !== stale?.dev ||
            current.ino !== stale.ino ||
            current.birthtimeNs !== stale.birthtimeNs
          )
            throw new Error(
              `Socket path changed before publication: ${socketPath}`,
            );
          unlinkSync(socketPath);
        }
        linkSync(privatePath, socketPath);
        const defaultSocket =
          endpoint?.defaultDatabase && socketFileIdentity(socketPath);
        if (defaultSocket) servingEndpoint = { ...endpoint, defaultSocket };
      } catch (error) {
        await close().catch(() => undefined);
        throw error;
      }
    },
    close,
  };
}

interface DaemonCallOptions {
  socketPath?: string;
  timeoutMs?: number;
  onRequestSent?: () => void;
}

type DaemonRequestPair<M extends DaemonMethod> = {
  [K in M]: [method: K, params: DaemonParams<K>];
}[M];

// Infer M from the first position and require a valid pair even when M is a union.
type DaemonCallArgs<M extends DaemonMethod, Tail extends unknown[]> = [
  method: M,
  params: DaemonParams<NoInfer<M>>,
  ...Tail,
] &
  [...DaemonRequestPair<M>, ...Tail];

export async function callDaemon<M extends DaemonMethod>(
  ...[method, params, options = {}]: DaemonCallArgs<
    M,
    [options?: DaemonCallOptions | undefined]
  >
): Promise<DaemonResult<M>> {
  return await callDaemonAtSocket(
    resolveSocketPath(options.socketPath),
    method,
    params,
    options.timeoutMs,
    options.onRequestSent,
  );
}

/** Send a request to an already resolved endpoint. */
export async function callDaemonAtSocket<M extends DaemonMethod>(
  socketPath: string,
  ...[method, params, timeoutMs = 2_000, onRequestSent]: DaemonCallArgs<
    M,
    [timeoutMs?: number | undefined, onRequestSent?: (() => void) | undefined]
  >
): Promise<DaemonResult<M>> {
  const request = {
    id: `${String(Date.now())}-${Math.random().toString(16).slice(2)}`,
    method,
    params,
  };

  return await new Promise<DaemonResult<M>>((resolve, reject) => {
    const socket = new net.Socket();
    const signal = hookDeadlineSignal();
    let buffer = '';
    let settled = false;

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      socket.removeAllListeners('data');
      socket.removeAllListeners('error');
      socket.removeAllListeners('connect');
      socket.removeAllListeners('close');
      socket.setTimeout(0);
      fn();
    };

    const fail = (error: Error) => {
      settle(() => {
        socket.once('error', () => {
          // Swallow late socket errors after we've already settled the promise.
        });
        socket.destroy();
        reject(error);
      });
    };

    const abort = (): void => {
      fail(
        new DaemonConnectionError(
          `Hook deadline reached at ${socketPath}`,
          undefined,
          requestSent,
          socketPath,
        ),
      );
    };

    // Set once the request is handed to a connected socket. From then on a
    // missing reply leaves the daemon's outcome unknown (`requestSent`).
    let requestSent = false;

    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });

    socket.setTimeout(timeoutMs, () => {
      // No reply in time — a connection failure, not a daemon-side
      // application error. Before the request was written it means no daemon
      // accepted the connection; after, the daemon may still be handling it.
      fail(
        new DaemonConnectionError(
          `Timed out waiting for AgentMon daemon at ${socketPath}`,
          undefined,
          requestSent,
          socketPath,
        ),
      );
    });

    socket.setEncoding('utf-8');
    socket.on('error', (error) => {
      // Socket-level errors (ECONNREFUSED, ENOENT, dropped connection, …) mean
      // no reply came back — classify them as connection failures so a
      // caller's "daemon unavailable" fallback can distinguish them from a real
      // daemon-side application error.
      fail(
        new DaemonConnectionError(
          error instanceof Error ? error.message : String(error),
          error,
          requestSent,
          socketPath,
        ),
      );
    });
    socket.on('close', () => {
      // The peer closed without a complete reply line (a close with an error
      // was already settled by the 'error' handler above). Without this, a
      // closed socket would leave the promise unsettled.
      fail(
        new DaemonConnectionError(
          `AgentMon daemon at ${socketPath} closed the connection without a reply`,
          undefined,
          requestSent,
          socketPath,
        ),
      );
    });
    socket.on('data', (chunk) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const raw = buffer.slice(0, newline);
      try {
        const response = daemonResponseSchema.parse(JSON.parse(raw));
        if (response.error) {
          if (isUnsupportedRequestResponse(response)) {
            fail(
              new DaemonUnsupportedRequestError(
                `AgentMon daemon at ${socketPath} does not support the "${method}" request (it may be running an older, incompatible build). Daemon replied: ${response.error}`,
              ),
            );
            return;
          }
          fail(new Error(response.error));
          return;
        }
        const result = decodeDaemonReply(method, response.result);
        settle(() => {
          // One response completes the Codex request; a peer need not send FIN.
          if (signal) {
            socket.once('error', () => {
              /* Ignore errors after the complete reply. */
            });
            socket.destroy();
          } else socket.end();
          resolve(result);
        });
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.on('connect', () => {
      if (hookDeadlineSignal()?.aborted) return;
      try {
        socket.write(`${JSON.stringify(request)}\n`);
        requestSent = true;
        onRequestSent?.();
      } catch (error) {
        fail(
          new DaemonConnectionError(
            error instanceof Error ? error.message : String(error),
            error,
            requestSent,
          ),
        );
      }
    });
    socket.connect(socketPath);
  });
}

export async function daemonAvailable(socketPath?: string): Promise<boolean> {
  try {
    await callDaemon(
      'ping',
      {},
      socketPath ? { socketPath, timeoutMs: 500 } : { timeoutMs: 500 },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Poll `socketPath` with {@link daemonAvailable} until something answers or
 * `timeoutMs` elapses. Used by every spawn-then-poll boot wait in the CLI —
 * `daemon run --detach` (15s/150ms), `session start`'s lazy boot (8s/150ms),
 * delivery recovery (8s/150ms), and `verify --use-workspace-daemon` (15s/300ms).
 * The caller chooses its readiness budget. A disconnected consumer can stop
 * waiting before the next probe, without cancelling a boot shared by other
 * sessions.
 */
export async function waitForDaemonAvailable(
  socketPath: string,
  timeoutMs: number,
  pollMs = 150,
  shouldContinue: () => boolean = () => true,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (shouldContinue()) {
    if (await daemonAvailable(socketPath)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return false;
}
