import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  type BigIntStats,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensurePrivateDir, writePrivateFileAtomic } from '@agentmonitors/core';
import type { ChannelRouteSnapshot } from './channel-route.js';
import { getCliVersion, loadedCliPath } from './cli-version.js';
import { resolveDataRoot, workspaceHash } from './workspace-paths.js';

/**
 * Durable liveness records for hooks, Claude channels, and Codex push (006 §12).
 *
 * A transport that is *up* is not the same as a transport that is *delivering
 * to this workspace*. The transports have distinct lifetimes:
 *
 * - `hook deliver` spawns a fresh CLI per prompt, so it re-resolves its
 *   workspace, socket, and binary every time — it self-heals, but it leaves no
 *   trace, so "is the hook wired up at all?" is unanswerable from outside.
 * - `channel serve` is a long-lived MCP subprocess that freezes its
 *   environment (`HOME`, `CLAUDE_PROJECT_DIR`, resolved socket, CLI binary) at
 *   session start. It keeps looking healthy after the daemon or workspace it
 *   resolved is gone, or after it resolved a *different* workspace than the one
 *   whose monitors the agent is waiting on.
 * - Codex push is hosted by the workspace daemon and refreshes a per-lead
 *   record after verifying the thread. The record alone does not prove reach;
 *   current route classification also needs the daemon's live state.
 *
 * Each writes the same record: a heartbeat naming the process, the
 * exact binary/version serving it, the environment it resolved, the socket and
 * workspace it is bound to, and when it last actually delivered something.
 * `doctor` reads them back and compares each against its *own* resolution of
 * the same values, which is what makes a misbound or stale transport visible
 * instead of silent.
 *
 * ## Why records carry an explicit TTL
 *
 * `updatedAt + ttlMs` is a lease, not just a display field. A channel server
 * that dies without cleanup (SIGKILL, host crash) leaves its file behind; a
 * consumer must be able to decide the record is dead *without* trusting the
 * writer to have removed it. Expressing that as an owner-declared TTL — rather
 * than a reader-side constant — keeps the decision correct if a future writer
 * heartbeats on a different cadence, and gives a lease primitive that a
 * later daemon-lifetime policy can consume directly.
 *
 * ## Storage layout
 *
 * Records live under the resolved data root, NOT under the per-workspace data
 * directory:
 *
 * ```
 * <dataRoot>/agentmonitors/transports/<transport>-<key>.json
 * ```
 *
 * This is deliberate and load-bearing. Storing a channel heartbeat inside the
 * workspace directory *it resolved* would make the single most important
 * failure mode undetectable: a channel server bound to workspace X cannot be
 * seen by a `doctor` run in workspace Y, because it wrote into X's directory.
 * A flat, data-root-wide registry lets `doctor` enumerate every transport on
 * the machine and match them to sessions, so "your session's channel is
 * bound to a different workspace" is a finding rather than an absence.
 *
 * (A transport running under a genuinely different `HOME`/`XDG_DATA_HOME`
 * resolves a different data root and is invisible from here by construction.
 * That case is reported as an *absence* with wording that names the
 * possibility — see `transport-health.ts` — never as a false "healthy".)
 *
 * @see ../../../docs/specs/006-agent-integration.md §12 (transport health)
 */

/**
 * Bump on incompatible field changes. Readers accept only the current shape
 * and version through {@link canReadHeartbeatRecord}; older and malformed
 * records are skipped, while newer versions also produce a health advisory.
 * No read migrates or deletes files. Write-path cleanup retains all unreadable
 * records until their mtime age exceeds {@link UNREADABLE_HEARTBEAT_REAP_AGE_MS}.
 * Cleanup checks the opened file's identity against the path before unlinking;
 * this check does not synchronize concurrent writers (see {@link reapHeartbeatFileIfExpired}).
 */
export const TRANSPORT_HEARTBEAT_SCHEMA_VERSION = 1;

/** Registry namespaces distinguish Codex push from both host hook and Claude channel. */
export type TransportName = 'hook' | 'channel' | 'codex';

/**
 * One transport's self-reported liveness. Every field answers a question that
 * has actually produced a silent delivery failure in the field, so none of them
 * is decorative:
 *
 * - `cliPath`/`execPath`/`version` — "which install is serving this session?"
 *   (a long-lived channel server can outlive the CLI upgrade that replaced it).
 * - `home`/`dataRoot` — "did this process resolve the same environment I did?"
 *   (the 2026-07-18 incident: a channel server pinned to a sandbox `HOME`).
 * - `workspacePath`/`socketPath` — "is it bound to the workspace whose monitors
 *   I am waiting on, and to the daemon I would reach?"
 * - `lastDeliveryAt` — liveness of *delivery*, not merely of the process.
 */
export interface TransportHeartbeat {
  schemaVersion: number;
  transport: TransportName;
  /** OS process id of the writer at the time it last heartbeat. */
  pid: number;
  /** CLI invocation path (`process.argv[1]`), or `''` if unavailable. */
  cliPath: string;
  /** Real path of the loaded CLI entry captured at process startup. */
  cliRealPath?: string;
  /** Node binary running the transport (`process.execPath`). */
  execPath: string;
  /** `@agentmonitors/cli` version, read from its manifest — never a literal. */
  version: string;
  /** `HOME` as the writer resolved it. */
  home: string;
  /** Data root as the writer resolved it (`XDG_DATA_HOME` aware). */
  dataRoot: string;
  /** Absolute workspace path the writer bound to. */
  workspacePath: string;
  /** Daemon socket path the writer bound to. */
  socketPath: string;
  /** Host session id, when known — both transports are session-scoped. */
  hostSessionId?: string;
  /** AgentMon session id the transport resolved, once it has one. */
  sessionId?: string;
  /** When this transport process started (ISO 8601). */
  startedAt: string;
  /** When this record was last written (ISO 8601) — the liveness signal. */
  updatedAt: string;
  /**
   * How long after `updatedAt` this record may still be trusted, in
   * milliseconds. Beyond it the record is stale (its writer is presumed gone).
   */
  ttlMs: number;
  /** When this transport last surfaced a delivery (ISO 8601), if ever. */
  lastDeliveryAt?: string;
  /**
   * Channel only: whether this process's pushes are confirmed to reach the
   * session, from host evidence (006 §4.5.2). Absent from records written by
   * builds that predate host confirmation; a reader treats that as unproven.
   */
  channelRoute?: ChannelRouteSnapshot;
}

/**
 * Default lease for a `channel serve` heartbeat: comfortably longer than its
 * 3s poll cadence, so an ordinarily-busy or briefly-blocked server is never
 * misreported as stale, but short enough that a killed server is recognized as
 * dead within a single agent turn rather than after minutes of silence.
 */
export const CHANNEL_HEARTBEAT_TTL_MS = 30_000;

/** A Codex turn observation cannot outlive its push heartbeat lease. */
export const CODEX_PUSH_VERIFICATION_TTL_MS = CHANNEL_HEARTBEAT_TTL_MS;

/**
 * Default lease for a `hook deliver` heartbeat. The hook transport fires only
 * when the user submits a prompt, so its record is expected to sit untouched
 * for as long as the human is idle; a short TTL would flag a perfectly healthy
 * hook transport as stale during a coffee break. This TTL therefore answers a
 * different question than the channel's: not "is a process alive right now"
 * (there is none between prompts — that is the design) but "has this workspace
 * seen the hook transport recently enough that we can say it is wired up".
 */
export const HOOK_HEARTBEAT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Retain unreadable evidence for two hook leases before write-path cleanup.
 * Uninterpretable payloads cannot supply a trusted timestamp or lease; their
 * filesystem mtime is the retention clock, including after a schema bump.
 * Cleanup reads mtime from the opened file and checks path identity before
 * unlinking; it creates no additional registry files.
 * @internal
 */
export const UNREADABLE_HEARTBEAT_REAP_AGE_MS = 2 * HOOK_HEARTBEAT_TTL_MS;

/** The machine-wide transport registry directory. */
export function transportRegistryDir(): string {
  return path.join(resolveDataRoot(), 'agentmonitors', 'transports');
}

/**
 * Sanitize a heartbeat key into a single safe path segment.
 *
 * The key is derived from a host session id, which is host-supplied input we do
 * not control: a value containing `/` or `..` would otherwise let a heartbeat
 * escape the registry directory and overwrite an unrelated file. Everything
 * outside a conservative allowlist collapses to `_`, and the cleaned prefix is
 * length bounded so a pathological id cannot blow past `NAME_MAX`.
 *
 * A collapsed/truncated key alone is not injective: `run:1` and `run_1`
 * collapse to the same cleaned prefix, and two ids differing only past
 * position 96 truncate identically — either case would let one session's
 * heartbeat silently clobber another's, and a reader would then judge the
 * WRONG session's binding. Appending a short hash of the RAW (untruncated,
 * unsanitized) key makes every distinct input map to a distinct filename
 * regardless of what the cleaned prefix collapses to.
 */
export function sanitizeKey(key: string): string {
  const cleaned = key.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 96);
  const base = cleaned.length > 0 ? cleaned : 'unknown';
  const suffix = createHash('sha256').update(key).digest('hex').slice(0, 8);
  return `${base}-${suffix}`;
}

function heartbeatPath(
  transport: TransportName,
  key: string,
  adapter?: string,
): string {
  return path.join(
    transportRegistryDir(),
    `${transport}${transport === 'hook' && adapter === 'codex' ? '@codex' : ''}-${sanitizeKey(key)}.json`,
  );
}

/**
 * The registry key for a transport's record.
 *
 * All transports are keyed by host session id when one is known: `channel
 * serve` is one long-lived process per host session, and `hook deliver` — a
 * fresh short-lived process per prompt — is keyed per SESSION rather than
 * per process, so a session's own record survives across prompts and is
 * overwritten in place by that session's next invocation, not by another
 * session's. Per-session keying is exactly what lets `doctor` ask "is *my*
 * session's transport bound to *my* workspace?" and "has *every* active lead
 * left its own evidence?" — see {@link heartbeatKey}'s body for why hook was
 * changed from per-workspace to per-session keying. Codex hooks use a separate
 * filename namespace so equal host IDs cannot overwrite Claude records. Codex
 * push has its own namespace and per-lead key, independent of hook records.
 */
export function heartbeatKey(
  transport: TransportName,
  input: { workspacePath: string; hostSessionId?: string },
): string {
  // Transports key per host session when one is known (issue #425 review,
  // round 6 follow-up). Keying `hook` per WORKSPACE meant each prompt
  // overwrote the last, so only ONE active lead could ever have a record —
  // which made the workspace-wide coverage check unable to tell a genuine gap
  // apart from a perfectly healthy workspace. Reproduced on the previous head:
  // two active leads that had BOTH just run `hook deliver` successfully still
  // reported `[hook-lead-uncovered]` against whichever prompted first, a
  // verdict of "via none: no delivery transport is listening", and exit 1 — a
  // false RED on a fully working setup, and permanent, since the single record
  // can only ever name one of them.
  //
  // Per-session keying makes the evidence real: each lead's own invocation
  // leaves its own record, so "no record for this lead" genuinely means no hook
  // invocation. Records stay bounded by SESSIONS, not prompts (a session
  // overwrites its own record in place), and expired ones are reaped on the
  // next write.
  if (input.hostSessionId) return input.hostSessionId;
  // No host session id: a manual/non-hook invocation. Fall back so the record
  // still has a stable home. Hash rather than embed the workspace path: paths
  // contain separators and can exceed a filename's length budget.
  // `workspaceHash` is the same canonical derivation `workspacePaths()` uses
  // (workspace-paths.ts) — imported rather than re-derived so the two can never
  // silently diverge.
  return transport === 'channel'
    ? `pid-${String(process.pid)}`
    : workspaceHash(input.workspacePath);
}

/** The fields a caller supplies; the rest are captured from the environment. */
export interface WriteHeartbeatInput {
  transport: TransportName;
  workspacePath: string;
  socketPath: string;
  hostSessionId?: string;
  sessionId?: string;
  /** Codex hook records occupy a distinct namespace from legacy Claude records. */
  adapter?: string;
  startedAt?: Date;
  ttlMs?: number;
  lastDeliveryAt?: Date;
  channelRoute?: ChannelRouteSnapshot;
  /** Injectable for tests; defaults to now. */
  now?: Date;
}

/**
 * Read the `lastDeliveryAt` an existing record at `target` already carries,
 * or `undefined` if there is none / it cannot be read. Best-effort: any
 * failure (missing file, corrupt JSON, invalid schema) is treated the same as
 * "nothing to carry forward" — this is a read on the hot write path, and a
 * transient read failure must degrade to "reset the field", never to a
 * thrown error.
 */
function readExistingLastDeliveryAt(target: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readRegularRecord(target));
    return canReadHeartbeatRecord(parsed) ? parsed.lastDeliveryAt : undefined;
  } catch {
    return undefined;
  }
}

/** Read a regular heartbeat without retaining its file identity. */
function readRegularRecord(filePath: string): string {
  return withRegularRecord(filePath, (content) => content);
}

/**
 * Open without following links or waiting on special files. Read only from a
 * regular descriptor and keep it pinned while the caller uses its observation.
 */
function withRegularRecord<T>(
  filePath: string,
  useRecord: (content: string, identity: BigIntStats) => T,
): T {
  const fd = openSync(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const identity = fstatSync(fd, { bigint: true });
    if (!identity.isFile()) {
      throw new Error('Heartbeat is not a regular file');
    }
    return useRecord(readFileSync(fd, 'utf8'), identity);
  } finally {
    closeSync(fd);
  }
}

/** Readers do not change permissions; an untrusted registry cannot supply evidence. */
function requirePrivateRegistry(): void {
  const info = lstatSync(transportRegistryDir());
  if (
    !info.isDirectory() ||
    (process.platform !== 'win32' &&
      ((info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid())))
  )
    throw new Error('Transport registry is not private');
}

/** @internal Tighten an owned registry before a daemon reads its leases. */
export function initializeTransportRegistry(): boolean {
  const registry = transportRegistryDir();
  try {
    try {
      const info = lstatSync(registry);
      if (
        !info.isDirectory() ||
        (process.platform !== 'win32' &&
          process.getuid &&
          info.uid !== process.getuid())
      )
        return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    ensurePrivateDir(registry);
    requirePrivateRegistry();
    return true;
  } catch {
    return false;
  }
}

/**
 * Write (or refresh) a transport heartbeat.
 *
 * **Never throws.** All writers are on delivery-critical paths — `hook
 * deliver` runs inside a host hook whose failure degrades the user's session,
 * and the channel and daemon-side Codex transports poll — so a health record must not
 * be able to break the thing it observes. A failed write degrades to "no
 * heartbeat", which the health surface already reports honestly as an absence.
 *
 * The write is atomic (temp file + `rename`) so a concurrent reader can never
 * observe a half-written record and misreport a healthy transport as corrupt.
 *
 * **Read-modify-write on `lastDeliveryAt`.** Every write is otherwise a whole
 * new record — `pid`/`version`/`home`/etc. always reflect the CURRENT writer,
 * never a stale prior value. `lastDeliveryAt` is the one field that must
 * survive a refresh that has nothing new to report: `hook deliver` spawns a
 * fresh process per prompt, so a caller that omits `lastDeliveryAt` (the
 * ordinary "nothing to surface this prompt" case) is not asserting "there was
 * never a delivery" — it has simply not observed one on THIS invocation. Without
 * carrying the prior value forward, every empty-prompt heartbeat silently reset
 * `last-delivery` to `never`, inverting the field's entire diagnostic purpose
 * (issue #425 review). An explicit `input.lastDeliveryAt` always wins over
 * whatever was on disk.
 */
export function writeTransportHeartbeat(
  input: WriteHeartbeatInput,
): TransportHeartbeat | undefined {
  try {
    ensurePrivateDir(transportRegistryDir());
    requirePrivateRegistry();
  } catch {
    return undefined;
  }
  const now = input.now ?? new Date();
  const workspacePath = path.resolve(input.workspacePath);
  const target = heartbeatPath(
    input.transport,
    heartbeatKey(input.transport, {
      workspacePath,
      ...(input.hostSessionId ? { hostSessionId: input.hostSessionId } : {}),
    }),
    input.adapter,
  );
  const lastDeliveryAt =
    input.lastDeliveryAt?.toISOString() ?? readExistingLastDeliveryAt(target);

  const record: TransportHeartbeat = {
    schemaVersion: TRANSPORT_HEARTBEAT_SCHEMA_VERSION,
    transport: input.transport,
    pid: process.pid,
    cliPath: process.argv[1] ?? '',
    ...(loadedCliPath ? { cliRealPath: loadedCliPath } : {}),
    execPath: process.execPath,
    version: getCliVersion(),
    home: os.homedir(),
    dataRoot: resolveDataRoot(),
    workspacePath,
    socketPath: input.socketPath,
    ...(input.hostSessionId ? { hostSessionId: input.hostSessionId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    startedAt: (input.startedAt ?? now).toISOString(),
    updatedAt: now.toISOString(),
    ttlMs:
      input.ttlMs ??
      (input.transport === 'codex'
        ? CODEX_PUSH_VERIFICATION_TTL_MS
        : input.transport === 'channel'
          ? CHANNEL_HEARTBEAT_TTL_MS
          : HOOK_HEARTBEAT_TTL_MS),
    ...(lastDeliveryAt ? { lastDeliveryAt } : {}),
    ...(input.channelRoute ? { channelRoute: input.channelRoute } : {}),
  };

  try {
    // Owner-only (0700) directory, `O_EXCL` temp file, then rename — the same
    // atomic-write contract `writePrivateFileAtomic` (local-permissions.ts)
    // uses for hook-state files, reused here rather than re-forked. The one
    // difference is the temp suffix: `.<pid>`, not the helper's fixed default,
    // because two transports refreshing the same record concurrently would
    // otherwise write the same temp file and could rename each other's
    // partial content into place.
    writePrivateFileAtomic(target, `${JSON.stringify(record, null, 2)}\n`, {
      tempSuffix: `.${String(process.pid)}`,
    });
  } catch {
    return undefined;
  }
  // Opportunistic GC lives SOLELY on the write path (issue #425 review,
  // round 6) — `readTransportHeartbeats` never mutates. A read-side reap
  // meant `doctor` itself deleted the only evidence of the failure it had
  // just reported: `[heartbeat-stale]` on run 1, then a clean "not
  // configured" idle verdict on run 2, purely because the diagnostic had
  // been invoked once already (005 §15's "diagnoses only, never mutates"
  // contract). A live process WRITING again is the genuine reconciliation
  // event a lapsed record should wait for; a bystander's read is not. A busy
  // channel poll writes its own record every ~3s regardless of whether
  // anything ever reads the registry, so this is still enough to reap OTHER
  // transports' expired records promptly rather than leaving them until
  // something else happens to write. Best-effort: a failed scan here must
  // not turn "write my own heartbeat" into a thrown error.
  try {
    reapExpiredHeartbeats(now);
  } catch {
    // Never throws (see the function doc above).
  }
  return record;
}

/** Remove a transport's heartbeat (clean shutdown). Never throws. */
export function removeTransportHeartbeat(
  transport: TransportName,
  input: { workspacePath: string; hostSessionId?: string },
): void {
  try {
    rmSync(heartbeatPath(transport, heartbeatKey(transport, input)), {
      force: true,
    });
  } catch {
    // Best-effort: a leftover record expires via its TTL anyway.
  }
}

/**
 * Type guard for a persisted record.
 *
 * Accepts `unknown` and validates every field it narrows: these files are on
 * disk, so they can be truncated, hand-edited, or written by a future version.
 * A partially-valid record is rejected outright rather than surfaced with
 * missing fields, because the health surface's whole job is comparing these
 * values — a silently-absent `workspacePath` would read as "no mismatch".
 */
export function isTransportHeartbeat(
  value: unknown,
): value is TransportHeartbeat {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const strings = [
    'cliPath',
    'execPath',
    'version',
    'home',
    'dataRoot',
    'workspacePath',
    'socketPath',
    'startedAt',
    'updatedAt',
  ];
  if (!strings.every((key) => typeof record[key] === 'string')) return false;

  // Numeric fields must be SEMANTICALLY valid, not merely `typeof === 'number'`
  // (issue #425 review). JSON has no `Infinity` literal, but `1e309` overflows
  // and `JSON.parse` hands back `Infinity` — which a bare typeof check accepts.
  // An infinite `ttlMs` then makes `isHeartbeatStale`'s `age > ttlMs` false
  // forever: the record is immortal, never reported stale, and never reaped, so
  // a dead transport reads as `running` permanently. That is precisely the
  // never-expires failure this module hardens against elsewhere (the
  // future-`updatedAt` clamp), reached through a different field. `NaN` is
  // equally poisonous — every comparison against it is `false`.
  //
  // `ttlMs` must additionally be POSITIVE: a zero or negative lease is not a
  // lease, and a negative one would report a record stale the instant it was
  // written.
  const ttlMs = record['ttlMs'];
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    return false;
  }
  const pid = record['pid'];
  if (!Number.isInteger(pid)) return false;
  const schemaVersion = record['schemaVersion'];
  if (!Number.isInteger(schemaVersion)) return false;
  if (
    record['transport'] !== 'hook' &&
    record['transport'] !== 'channel' &&
    record['transport'] !== 'codex'
  ) {
    return false;
  }
  const optionalStrings = [
    'cliRealPath',
    'hostSessionId',
    'sessionId',
    'lastDeliveryAt',
  ] as const;
  if (
    !optionalStrings.every(
      (key) => record[key] === undefined || typeof record[key] === 'string',
    )
  ) {
    return false;
  }
  return (
    record['channelRoute'] === undefined ||
    isChannelRouteSnapshot(record['channelRoute'])
  );
}

const CHANNEL_ROUTE_EVIDENCE: readonly string[] = [
  'no-push-yet',
  'no-transcript',
  'unconfirmed-push',
  'push-failed',
  'confirmed-push',
];

/** Whether a value is a well-formed {@link ChannelRouteSnapshot}. */
export function isChannelRouteSnapshot(
  value: unknown,
): value is ChannelRouteSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const route = value as Record<string, unknown>;
  if (route['state'] !== 'confirmed' && route['state'] !== 'unproven') {
    return false;
  }
  if (
    typeof route['evidence'] !== 'string' ||
    !CHANNEL_ROUTE_EVIDENCE.includes(route['evidence'])
  ) {
    return false;
  }
  // Only a confirmed push can establish a confirmed route. An unproven route
  // may still carry the time of an earlier confirmed push.
  const confirmed = route['state'] === 'confirmed';
  if (confirmed !== (route['evidence'] === 'confirmed-push')) return false;
  const lastConfirmedAt = route['lastConfirmedAt'];
  if (lastConfirmedAt === undefined) return !confirmed;
  if (typeof lastConfirmedAt !== 'string') return false;
  const timestamp = Date.parse(lastConfirmedAt);
  return (
    Number.isFinite(timestamp) &&
    new Date(timestamp).toISOString() === lastConfirmedAt
  );
}

/**
 * The sole interpretation gate for persisted heartbeat payloads.
 * Shape validity alone never establishes compatibility with this CLI.
 * @internal
 */
export function canReadHeartbeatRecord(
  value: unknown,
): value is TransportHeartbeat {
  return (
    isTransportHeartbeat(value) &&
    value.schemaVersion === TRANSPORT_HEARTBEAT_SCHEMA_VERSION
  );
}

/** Result of a registry scan that distinguishes "empty" from "unreadable". */
export interface ReadTransportHeartbeatsResult {
  records: TransportHeartbeat[];
  /** Registry-wide evidence only: unreadable payloads cannot establish binding. */
  newerSchemaPresent: boolean;
  /**
   * Whether the registry DIRECTORY itself failed to read (e.g. a transient
   * `EMFILE`/`EACCES`) — as opposed to the directory reading fine but
   * containing zero, malformed, or future-schema files, none of which are a
   * read failure. A caller that must not mistake "I couldn't prove there's no
   * live transport" for "there is no live transport" (the daemon's reap check
   * and doctor) must preserve this distinction. Newer-format evidence is
   * reported separately by `newerSchemaPresent`.
   */
  readFailed: boolean;
  /**
   * A channel file was listed but could not be read. Its workspace and
   * liveness are unknown, so absence of a readable record cannot prove that
   * no channel is running.
   */
  unreadableChannelRecord?: true;
}

/**
 * Read every heartbeat in the machine-wide registry, reporting whether the
 * scan itself succeeded.
 *
 * Unreadable, malformed, or future-schema individual FILES are skipped rather
 * than throwing: one corrupt record must not blind a caller to every other
 * transport on the machine. A missing registry directory is simply an empty,
 * successful result — the ordinary state before any transport has ever run.
 * Directory listing failures and unreadable channel files are reported
 * separately. Valid records remain available even if a sibling cannot be read.
 *
 * **Pure — never mutates, never reaps** (issue #425 review, round 6). This
 * function takes no `now` and has no GC side effect; a stale-past-TTL record
 * is returned exactly as read, every time, until something else reconciles
 * it. That is deliberate: `doctor` is 005 §15's "diagnoses only" surface, and
 * reaping on THIS read path previously let one `doctor` invocation destroy
 * the only evidence of the failure it had just reported — the record proving
 * `[heartbeat-stale]` on run 1 was gone by run 2, which then saw no
 * configured transports and reported a clean idle/exit-0 verdict for a
 * transport that was, in fact, still dead. Expiry reconciliation belongs
 * solely to {@link writeTransportHeartbeat}'s call to
 * {@link reapExpiredHeartbeats}: a live process WRITING again is the genuine
 * "this transport is back" event, whereas a bystander merely reading the
 * registry is not, and must not be able to erase what it observes.
 */
export function readTransportHeartbeatsResult(): ReadTransportHeartbeatsResult {
  let names: string[];
  try {
    requirePrivateRegistry();
    names = readdirSync(transportRegistryDir());
  } catch (error) {
    // A missing directory (ENOENT) is the ordinary state before any transport
    // has ever run on this machine, NOT a read failure — every other error
    // (EACCES, EMFILE, ENOTDIR, ...) means the listing genuinely could not be
    // proven empty, which callers that fail closed (the reaper) must be able
    // to tell apart from "confirmed nothing here".
    const code = (error as NodeJS.ErrnoException).code;
    return {
      records: [],
      newerSchemaPresent: false,
      readFailed: code !== 'ENOENT',
    };
  }
  const records: TransportHeartbeat[] = [];
  let unreadableChannelRecord = false;
  let newerSchemaPresent = false;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let record: string;
    try {
      record = readRegularRecord(path.join(transportRegistryDir(), name));
    } catch (error) {
      // A channel can shut down between listing and opening its record.
      if (
        name.startsWith('channel-') &&
        (error as NodeJS.ErrnoException).code !== 'ENOENT'
      )
        unreadableChannelRecord = true;
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(record);
      if (canReadHeartbeatRecord(parsed)) {
        records.push(parsed);
      } else if (
        typeof parsed === 'object' &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        'schemaVersion' in parsed
      ) {
        // Only the format marker is understood; no transport, lease or binding
        // from an incompatible payload is trusted as current-schema evidence.
        const version = parsed.schemaVersion;
        if (
          typeof version === 'number' &&
          Number.isInteger(version) &&
          version > TRANSPORT_HEARTBEAT_SCHEMA_VERSION
        ) {
          newerSchemaPresent = true;
        }
      }
    } catch {
      // Per-file parse failure stays skipped — not a registry-level failure.
      continue;
    }
  }
  return {
    records,
    newerSchemaPresent,
    readFailed: false,
    ...(unreadableChannelRecord ? { unreadableChannelRecord: true } : {}),
  };
}

/**
 * Read every heartbeat in the machine-wide registry.
 *
 * A wrapper for callers that intentionally treat a registry-level read failure
 * as no records. Doctor preserves failure and newer-format evidence; cleanup
 * reads files separately to age unreadable payloads by filesystem mtime.
 */
export function readTransportHeartbeats(): TransportHeartbeat[] {
  return readTransportHeartbeatsResult().records;
}

/**
 * Reap expired leases and unreadable files past the mtime retention age.
 * **Write path only.** Temporary files are excluded by the read-path pattern.
 *
 * Deliberately NOT folded into {@link readTransportHeartbeats} (issue #425
 * review). Reaping during a read made the diagnostic destroy its own evidence:
 * the first `agentmonitors doctor` reported `[heartbeat-stale]` and exited 1,
 * and the second — with the lead session and daemon completely unchanged, and
 * nothing recovered — found no record at all, took the "no transport has ever
 * reported in" branch, and exited 0. A dead channel server looked fixed purely
 * because someone had looked at it. It also made `doctor` mutate state, which
 * 005 §15 explicitly says it never does.
 *
 * A stale record is therefore durable: it keeps reporting the failure on every
 * health check until a transport actually WRITES again, which is the real
 * reconciliation event — a live process re-registering — rather than a
 * bystander's read.
 *
 * Never throws: reaping is best-effort housekeeping and must not turn "write my
 * own heartbeat" into a failure.
 */
export function reapExpiredHeartbeats(now: Date): void {
  let names: string[];
  try {
    requirePrivateRegistry();
    names = readdirSync(transportRegistryDir());
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(transportRegistryDir(), name);
    try {
      reapHeartbeatFileIfExpired(filePath, now);
    } catch {
      continue;
    }
  }
}

/**
 * Read and age one opened file, then compare its path's stat observations before
 * unlinking. The descriptor pins the judged inode. When both observations have
 * non-zero inode numbers, device/inode comparison identifies that file exactly.
 * Device, size and mtime always participate; if either inode is zero, ctime and
 * birthtime are compared too, with zero birthtime agreeing only with zero.
 *
 * Without inode identity this is best-effort: absent, synthesized or coarse
 * timestamps can match across different files. A heartbeat published between
 * cleanup's first read and its final path check can therefore be removed.
 * Bigint stats retain reported precision; they cannot supply missing identity.
 * Even with exact inode identity, publication after lstat but before rmSync
 * remains a race. In every case cleanup creates no files or alternate names,
 * and the next heartbeat write recreates a removed record. A failed unlink
 * leaves the original path available to subsequent passes.
 */
function reapHeartbeatFileIfExpired(filePath: string, now: Date): void {
  withRegularRecord(filePath, (content, identity) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      // Invalid JSON and unreadable payloads share the mtime retention rule.
      parsed = undefined;
    }
    const expired = canReadHeartbeatRecord(parsed)
      ? isHeartbeatStale(parsed, now)
      : BigInt(now.getTime()) * 1_000_000n - identity.mtimeNs >
        BigInt(UNREADABLE_HEARTBEAT_REAP_AGE_MS) * 1_000_000n;
    if (!expired) {
      return;
    }

    const current = lstatSync(filePath, { bigint: true });
    if (
      identity.dev !== current.dev ||
      identity.size !== current.size ||
      identity.mtimeNs !== current.mtimeNs ||
      (identity.ino !== 0n && current.ino !== 0n
        ? identity.ino !== current.ino
        : identity.ctimeNs !== current.ctimeNs ||
          identity.birthtimeNs !== current.birthtimeNs)
    ) {
      return;
    }
    rmSync(filePath, { force: true });
  });
}

/**
 * Tolerance for ordinary clock skew between a heartbeat's writer and whatever
 * process later reads it back (`doctor`, GC on the next write). A few seconds
 * of drift between two processes' clocks is normal; anything beyond it is not
 * skew, it is a corrupt or forged record.
 */
export const HEARTBEAT_FUTURE_TOLERANCE_MS = 5_000;

/** Compare socket spellings using the same lexical identity as heartbeat binding. */
export function socketPathsMatch(left: string, right: string): boolean {
  return path.resolve(left) === path.resolve(right);
}

/**
 * Whether `heartbeat` is bound to the given workspace AND daemon socket.
 *
 * This is the single definition of "does this heartbeat belong to this
 * daemon/workspace" (issue #435 review, PR #461): the daemon's reap check and
 * `transport-health`'s socket-mismatch check each independently compared
 * `workspacePath`/`socketPath`, one via `path.resolve` on both sides and the
 * other via raw string equality, which meant a trailing slash or a `./`
 * segment could make the same binding look matched in one place and
 * mismatched in the other. `path.resolve` is applied to both sides on both
 * fields so that kind of textual noise never causes a false mismatch.
 * Symlink/realpath resolution is deliberately NOT applied here — a workspace
 * or socket path reached through a symlink is tracked as a separate concern.
 */
export function heartbeatMatchesBinding(
  heartbeat: TransportHeartbeat,
  binding: { workspacePath: string; socketPath: string },
): boolean {
  return (
    path.resolve(heartbeat.workspacePath) ===
      path.resolve(binding.workspacePath) &&
    socketPathsMatch(heartbeat.socketPath, binding.socketPath)
  );
}

/** Whether a record's lease has expired as of `now`. */
export function isHeartbeatStale(
  heartbeat: TransportHeartbeat,
  now: Date,
): boolean {
  const updatedAt = Date.parse(heartbeat.updatedAt);
  // An unparseable timestamp cannot be shown to be fresh, so treat it as stale
  // — the conservative direction: we would rather flag a live transport for
  // inspection than report a dead one as healthy.
  if (Number.isNaN(updatedAt)) return true;
  const age = now.getTime() - updatedAt;
  // A negative `age` means `updatedAt` is in the future relative to `now`. Past
  // the small clock-skew tolerance above, that can only be a corrupt record or
  // a writer with a badly wrong clock — and treating a future timestamp as
  // "infinitely fresh" is the wrong failure mode: it would never age past its
  // TTL, so `reapExpiredHeartbeats`' write-path GC (round 7 — reads are
  // deliberately pure, see `readTransportHeartbeats` above) would never reap
  // it, and `doctor` would keep reporting a possibly-dead transport as
  // `running` forever (issue #425 review, round 4). Report it as stale
  // instead — the same conservative direction as the unparseable-timestamp
  // case above.
  if (age < -HEARTBEAT_FUTURE_TOLERANCE_MS) return true;
  return age > heartbeat.ttlMs;
}
