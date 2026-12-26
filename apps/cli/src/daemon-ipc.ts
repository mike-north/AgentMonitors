/** Local daemon transport: bounded request admission, dispatch, and connection lifecycle. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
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
import type { LastTickReport } from './daemon-replies.js';
import { hookDeadlineSignal } from './codex-hook-deadline.js';
import { writeCodexDiagnostic } from './codex-hook-diagnostics.js';
import {
  INPUT_LIMIT_ERROR_CODE,
  MAX_DAEMON_REQUEST_BYTES,
  requestInputLimitViolation,
} from './input-limits.js';
import { resolveDbPath } from './db-path.js';
import {
  DAEMON_PROTOCOL_VERSION,
  daemonMethods,
  decodeDaemonReply,
  isDaemonMethod,
  type DaemonMethod,
  type DaemonObservationLoop,
  type DaemonParams,
  type DaemonResult,
} from './daemon-methods.js';
import { resolveDataRoot, resolvePathIdentity } from './workspace-paths.js';

export type { DaemonStatusResult, LastTickReport } from './daemon-replies.js';

/** How long a stopping daemon lets replies in flight reach their clients. */
const SHUTDOWN_REPLY_GRACE_MS = 1_000;

/** Socket paths above this many bytes are redirected to a shorter path. @internal */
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
  /** Built CLI entry for fixtures that start this server in the test process. @internal */
  startupCliPathForTest?: string;
  socketPath: string;
  onStop?: () => void;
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
  /** Read the report of the loop's last finished tick, echoed on `status`. */
  lastTick?: () => LastTickReport | undefined;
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
 * A {@link DaemonConnectionError} raised because no reply arrived within the
 * call's timeout. The daemon may only be busy, so a bounded poll can ask again;
 * a refused or dropped connection is not this.
 */
export class DaemonTimeoutError extends DaemonConnectionError {}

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
 * path exceeded the ~100-byte AF_UNIX limit, and on macOS `os.tmpdir()` is a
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

  // The kernel's limit is in bytes, not characters.
  const bytes = Buffer.byteLength(candidate);
  if (bytes <= MAX_UNIX_SOCKET_PATH_LENGTH) {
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

  if (options.explicit && overridePath !== undefined) {
    const warning = `Warning: --socket path "${overridePath}" is ${String(bytes)} bytes, which exceeds the ${String(MAX_UNIX_SOCKET_PATH_LENGTH)}-byte AF_UNIX socket path limit. Falling back to ${substituted}.\n`;
    if (hookDeadlineSignal()) writeCodexDiagnostic(warning);
    else process.stderr.write(warning);
  }

  return substituted;
}

function cleanupSocket(socketPath: string): void {
  try {
    rmSync(socketPath);
  } catch (error) {
    const code = isErrnoException(error) ? String(error.code) : '';
    if (code !== 'ENOENT') throw error;
  }
}

/** The identity of the file at `socketPath`, or undefined when it is gone. */
function socketFileIdentity(socketPath: string): string | undefined {
  const stat = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
  return stat && `${String(stat.dev)}:${String(stat.ino)}`;
}

/**
 * Node listens and connects on a TCP port, not a socket file, when the value
 * reads as a non-negative number (`--socket 48123`).
 */
export function isTcpPort(socketPath: string): boolean {
  // Must match Node's own rule: net.connect and listen read any such string as
  // a port, so a narrower test would split server and clients.
  return Number(socketPath) >= 0;
}

/**
 * A short sibling of `socketPath` to bind before renaming into place. Node
 * unlinks the path it bound when a server closes, whatever is there by then, so
 * the daemon binds a name nothing else uses and removes `socketPath` itself.
 * The name is at most three bytes, so it fits whenever `socketPath` nearly does.
 * The directory is kept as spelled, preserving the kernel's path traversal.
 */
function stagingSocketPath(socketPath: string): string {
  const base = path.basename(socketPath);
  const directory = socketPath.slice(0, socketPath.length - base.length);
  let staged: string;
  do {
    staged = `${directory}~${randomBytes(2).toString('base64url').slice(0, 2)}`;
  } while (staged === socketPath || existsSync(staged));
  return staged;
}

/**
 * Attempt a short-lived connect to socketPath. Returns true if something
 * answered (a real daemon is running), false if the socket is stale / absent.
 *
 * Used by listen() to distinguish a live EADDRINUSE from a stale one so we
 * only unlink when nothing is actually listening (no-clobber invariant).
 */
function probeSocket(socketPath: string, timeoutMs = 500): Promise<boolean> {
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
      done(false);
    });
    sock.on('connect', () => {
      done(true);
    });
    sock.on('error', () => {
      done(false);
    });
    sock.connect(socketPath);
  });
}

// ---------------------------------------------------------------------------
// Startup lock — serialises the probe→unlink→bind critical section
// ---------------------------------------------------------------------------

/**
 * Path of the startup lock directory for a given socket path.
 *
 * We use a directory (not a file) because mkdir is atomic on all POSIX
 * filesystems: exactly one process gets EEXIST, all others succeed.  A file
 * created with O_EXCL would work too, but the dir approach lets us recover
 * the holder PID without a separate read step.
 */
export function lockPath(socketPath: string): string {
  return `${socketPath}.lock.d`;
}

/** Options for {@link acquireLock}. @internal */
export interface OwnerLockOptions {
  /** Treat a lock held longer than this as stale, whatever its owner. */
  maxAgeMs?: number;
}

const ownerSchema = z.object({
  pid: z.number().int().positive(),
  start: z.string().nullable(),
  acquiredAt: z.number(),
});

/** Owner entries this process published, by lock directory. */
const ownedLocks = new Map<string, string>();
let ownStart: string | null | undefined;

function currentStartIdentity(): string | null {
  // Unknown on platforms without a start-time source: liveness then falls
  // back to the PID alone.
  ownStart ??= readProcessStartIdentity(process.pid) ?? null;
  return ownStart;
}

/**
 * Whether a recorded owner still runs. The PID must name a live process with
 * the recorded start identity, so a reused PID never holds a lock (008 §5).
 * Without a recorded or readable start identity, only the PID is checked.
 * @internal
 */
export function lockOwnerAlive(pid: number, start: string | null): boolean {
  const current = readProcessStartIdentity(pid);
  if (current === null) return false;
  if (current !== undefined && start !== null) return current === start;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return !(isErrnoException(error) && error.code === 'ESRCH');
  }
}

/**
 * Take an owner-only directory lock. The directory appears atomically with
 * exactly one uniquely named owner entry that records the owner's PID and
 * process start identity, so a waiter can tell a live owner from a dead or
 * recycled one. A stale owner is displaced by removing its own entry and
 * renaming a new, populated directory over the emptied one: two contenders
 * cannot both remove the same entry, so at most one takes over.
 *
 * A lock written by an older CLI holds a bare `pid` file; it is judged by PID.
 * Returns false while a live owner holds the lock.
 * @internal
 */
export function acquireLock(
  lock: string,
  options: OwnerLockOptions = {},
): boolean {
  const owner = `owner-${randomUUID()}`;
  const staging = mkdtempSync(`${lock}.new-`);
  try {
    writeFileSync(
      path.join(staging, owner),
      JSON.stringify({
        pid: process.pid,
        start: currentStartIdentity(),
        acquiredAt: Date.now(),
      }),
      { mode: PRIVATE_FILE_MODE },
    );
    restrictExistingPathMode(staging, PRIVATE_DIR_MODE);
    const publish = (): boolean => {
      try {
        renameSync(staging, lock);
        ownedLocks.set(lock, owner);
        return true;
      } catch (error) {
        if (
          isErrnoException(error) &&
          ['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code ?? '')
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
    // An empty directory has no owner: a release or takeover was interrupted
    // or is in progress. Renaming over it succeeds for one contender only.
    if (entries.length === 0) return publish();
    if (entries.length !== 1 || entries[0] === undefined) return false;
    const entry = entries[0];
    const entryPath = path.join(lock, entry);
    let holder: z.infer<typeof ownerSchema>;
    try {
      const text = readFileSync(entryPath, 'utf8');
      holder =
        entry === 'pid'
          ? { pid: Number(text.trim()), start: null, acquiredAt: Date.now() }
          : ownerSchema.parse(JSON.parse(text));
    } catch {
      return false;
    }
    const valid = Number.isSafeInteger(holder.pid) && holder.pid > 0;
    const expired =
      options.maxAgeMs !== undefined &&
      Date.now() - holder.acquiredAt > options.maxAgeMs;
    if (valid && !expired && lockOwnerAlive(holder.pid, holder.start))
      return false;
    try {
      unlinkSync(entryPath);
    } catch {
      // Another contender displaced this owner first.
      return false;
    }
    // Only an empty directory can be replaced by rename.
    return publish();
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Release a lock taken by {@link acquireLock} in this process. @internal */
export function releaseLock(lock: string): void {
  const owner = ownedLocks.get(lock);
  if (!owner) return;
  ownedLocks.delete(lock);
  try {
    unlinkSync(path.join(lock, owner));
    rmdirSync(lock);
  } catch {
    // A contender displaced an expired claim, or already replaced the
    // emptied directory.
  }
}

/**
 * Attempt to acquire the startup (bind) lock for `socketPath`: the directory
 * `<socketPath>.lock.d`, owned as described in {@link acquireLock}. Returns
 * true when the lock is held, false if a live peer holds it.
 */
export function acquireStartupLock(socketPath: string): boolean {
  return acquireLock(lockPath(socketPath));
}

/**
 * Release the startup lock acquired by {@link acquireStartupLock}.
 * Called immediately after `server.listen()` resolves (or rejects); from that
 * point on the bound socket itself is the liveness signal.
 */
export function releaseStartupLock(socketPath: string): void {
  releaseLock(lockPath(socketPath));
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
  startupCliPathForTest,
  socketPath,
  onStop,
  reapAfterMs,
  lastTick,
  observationLoop,
  codexDeliveryStatus,
}: DaemonServerOptions): {
  listen(): Promise<void>;
  close(): Promise<void>;
  /**
   * Resolves once every admitted request has finished, answered or not. After
   * {@link close}, wait for this before closing the database they write to.
   */
  settled(): Promise<void>;
} {
  ensureSocketDir(socketPath);
  const dataRoot = resolvePathIdentity(resolveDataRoot());
  const testStartupEntry = startupCliPathForTest
    ? resolvePathIdentity(startupCliPathForTest)
    : undefined;

  // The file this server published at `socketPath`, while it is listening.
  let publishedIdentity: string | undefined;
  let closing: Promise<void> | undefined;
  const connections = new Set<net.Socket>();
  const dispatches = new Set<Promise<void>>();
  const server = net.createServer((socket) => {
    connections.add(socket);
    socket.once('close', () => {
      connections.delete(socket);
    });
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
        // After the reply to this request has been written.
        setImmediate(() => {
          void shutdown().catch(() => {
            // close() reports the same failure to the daemon's owner.
          });
        });
      };

      // Dispatch validates params synchronously (Zod `.parse()` can
      // throw before any Promise is returned). Wrapping the call in
      // `Promise.resolve().then(...)` converts such a synchronous throw into a
      // rejection the `.catch` below turns into an error *response* — otherwise
      // it would propagate out of this socket 'data' handler and kill the whole
      // daemon process (issue #292 review). One bad request must never take the
      // daemon down.
      const dispatch = Promise.resolve()
        .then(() =>
          daemonMethods[request.method].dispatch(request.params, {
            runtime,
            dbPath,
            dataRoot,
            startupCliPathForTest: testStartupEntry,
            stop,
            reapAfterMs: reapAfterMs ?? 0,
            lastTick: lastTick?.(),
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
        })
        .finally(() => {
          dispatches.delete(dispatch);
        });
      dispatches.add(dispatch);
    });
  });

  /**
   * Remove the socket, stop accepting and end every connection, once. A
   * successor may bind `socketPath` as soon as this starts, so the path is
   * unlinked only here, and only while it still names this server's file.
   * Replies in flight get a short grace; a silent client cannot hold shutdown.
   * Requests still running then lose only their reply; see `settled`.
   */
  function shutdown(): Promise<void> {
    closing ??= new Promise<void>((resolve, reject) => {
      let unlinkError: Error | undefined;
      try {
        // The bound server still holds its inode, so no other file can have
        // the same identity.
        if (
          publishedIdentity !== undefined &&
          socketFileIdentity(socketPath) === publishedIdentity
        )
          cleanupSocket(socketPath);
      } catch (error) {
        unlinkError = error instanceof Error ? error : new Error(String(error));
      }
      publishedIdentity = undefined;
      const grace = setTimeout(() => {
        for (const socket of connections) socket.destroy();
      }, SHUTDOWN_REPLY_GRACE_MS);
      server.close((error) => {
        clearTimeout(grace);
        const failure = error ?? unlinkError;
        if (failure) reject(failure);
        else resolve();
      });
    });
    return closing;
  }

  const bind = (target: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      // Bind under a restrictive (`0o077`) umask so the socket file is born
      // `0600` instead of at the umask-default mode — closing the
      // bind→chmod window in which the socket briefly sat world-connectable
      // (issue #292 review). Node binds a Unix domain socket synchronously
      // inside `listen()`, so the umask is still restricted when the socket
      // file is created and is restored before the async 'listening'
      // callback runs. The owner-only parent directory (§3.1) remains the
      // load-bearing guard; `chmodSync` follows symlinks, so the umask +
      // private directory — not the post-bind chmod — is what actually
      // closes the race.
      withRestrictedUmask(() => {
        // A port is bound on loopback only. The socket's 0600 mode and the
        // private directory do not exist for a port, and the IPC has no auth,
        // so an all-interfaces bind would expose every daemon method.
        const onListening = (): void => {
          server.off('error', reject);
          resolve();
        };
        if (isTcpPort(target))
          server.listen(Number(target), '127.0.0.1', onListening);
        else server.listen(target, onListening);
      });
    });

  return {
    async listen() {
      // Acquire the per-workspace startup lock before entering the
      // probe→unlink→bind critical section.  This prevents the TOCTOU race
      // where two daemons both see "stale socket", both unlink, and the second
      // removes the first's just-bound socket — leaving two daemons running on
      // the same workspace (issue #68).
      //
      // The lock is a directory (<socketPath>.lock.d); mkdir is atomic on POSIX.
      // We write our pid inside so a future caller can detect us as dead (stale-
      // lock recovery).  We release the lock immediately after bind() completes —
      // from that point the bound socket itself is the liveness signal.
      const locked = acquireStartupLock(socketPath);
      if (!locked) {
        // A live peer is in the middle of (or just completed) its own startup.
        // Behave as if we hit EADDRINUSE so the caller's "already running" guard
        // takes over.
        throw Object.assign(
          new Error('EADDRINUSE: startup lock held by peer'),
          {
            code: 'EADDRINUSE',
          },
        );
      }

      try {
        // Probe the socket: a live daemon answers → keep it (no-clobber) and
        // report "already running". A stale file (no listener) is unlinked.
        if (await probeSocket(socketPath)) {
          throw Object.assign(
            new Error(
              `listen EADDRINUSE: address already in use ${socketPath}`,
            ),
            { code: 'EADDRINUSE' },
          );
        }
        // A port has no file: nothing to stage, rename, restrict or remove, and
        // a file that happens to share the number is not ours.
        if (isTcpPort(socketPath)) {
          await bind(socketPath);
          return;
        }
        try {
          unlinkSync(socketPath);
        } catch (unlinkErr) {
          const code = isErrnoException(unlinkErr)
            ? String(unlinkErr.code)
            : '';
          if (code !== 'ENOENT') throw unlinkErr;
        }
        const staged = stagingSocketPath(socketPath);
        await bind(staged);
        try {
          publishedIdentity = socketFileIdentity(staged);
          renameSync(staged, socketPath);
        } catch (error) {
          publishedIdentity = undefined;
          server.close();
          throw error;
        }
        // Re-assert owner-only on the just-bound socket (defense-in-depth on top
        // of the restricted-umask bind above), so other local users cannot
        // connect to the unauthenticated daemon even where the platform enforces
        // socket permission bits (issue #292).
        restrictSocketMode(socketPath);
      } finally {
        // Release immediately — the bound socket is the liveness signal now.
        releaseStartupLock(socketPath);
      }
    },
    close: shutdown,
    async settled() {
      await Promise.allSettled(dispatches);
    },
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
        new DaemonTimeoutError(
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

/** What a hook found at its daemon endpoint. @internal */
export type DaemonProbe =
  | { state: 'compatible' }
  | { state: 'incompatible'; protocol: number | undefined }
  | { state: 'absent' };

/**
 * Ping the daemon once and compare its protocol with this CLI's (002 §10.4).
 * Hook lifecycle and delivery writes go only to a compatible daemon. This is
 * the same single request as {@link daemonAvailable}.
 * @internal
 */
export async function probeDaemon(socketPath: string): Promise<DaemonProbe> {
  let reply: unknown;
  try {
    reply = await callDaemon('ping', {}, { socketPath, timeoutMs: 500 });
  } catch {
    return { state: 'absent' };
  }
  const protocol =
    typeof reply === 'object' &&
    reply !== null &&
    'protocol' in reply &&
    typeof reply.protocol === 'number'
      ? reply.protocol
      : undefined;
  return protocol === DAEMON_PROTOCOL_VERSION
    ? { state: 'compatible' }
    : { state: 'incompatible', protocol };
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
 * and `verify --use-workspace-daemon` (15s/300ms) — so "wait for a daemon we
 * just spawned to come up" stays one notion with one behavior instead of three
 * hand-rolled copies with slightly different timeout/poll constants (issue
 * #389 review finding 7). Each call site keeps its own pre-existing
 * timeout/poll values; only the polling loop itself is shared.
 */
export async function waitForDaemonAvailable(
  socketPath: string,
  timeoutMs: number,
  pollMs = 150,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await daemonAvailable(socketPath)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
