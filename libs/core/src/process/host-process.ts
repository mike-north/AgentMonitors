/**
 * Host-process identification for session liveness (002 §6.3, Refs #396).
 *
 * A hook-driven session is alive while the host process that owns it is
 * alive. This module finds that process by walking up the hook's own process
 * ancestry and records its identity as `(pid, startTime)`: the same evidence
 * {@link readProcessTable} reports, so a later liveness check can compare a
 * fresh reading with the record and tell a reused pid from the original
 * process.
 *
 * The walk abstains whenever the answer is not certain. A hook runs under one
 * or more wrapper shells, so the hook's parent is often not the host. The walk
 * climbs only through processes the caller's {@link HostProcessSignature}
 * names as intermediaries, and it records `unknown` when:
 *
 * - a parent exits during the walk, or the walk reaches pid 1 or its depth cap
 *   without finding a host (a missing parent, or a hook run by hand);
 * - an unrecognised process sits between the hook and the first host match;
 * - a second host match sits anywhere above the first (a host launched by
 *   another host, or a launcher wrapper), so it is not clear which one owns
 *   the session. A launcher such as `node` counts as a host when its command
 *   line shows the host's entrypoint;
 * - the walk does not finish within its time budget;
 * - the candidate's identity changes while the walk confirms it (the pid was
 *   reused, or the link from the process below it no longer points at it);
 * - the platform has no process evidence, or a read fails.
 *
 * Detection only reads process metadata. It never signals anything and never
 * sends anything into the host's conversation.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProcessTableReading } from './process-table.js';

/**
 * One process in the hook's ancestry: its pid, its parent pid, its start
 * identity, and its command name.
 *
 * `startTime` uses the same opaque per-platform token as
 * {@link ProcessIdentityRecord.startTime} (Linux: clock ticks since boot from
 * `/proc/<pid>/stat`; macOS: the `ps` `lstart` text), so the two can be compared
 * for equality. `command` is the platform's short command name (Linux `comm`;
 * macOS `comm`, which may be a path).
 *
 * @public
 */
export interface HostAncestryEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly startTime: string;
  readonly command: string;
}

/**
 * The result of reading one process for the ancestry walk.
 *
 * - `found`: the process exists and was read.
 * - `absent`: no process holds that pid now.
 * - `unreadable`: the read failed or the platform has no evidence. The walk
 *   treats this as missing evidence and abstains.
 *
 * @public
 */
export type HostAncestryLookup =
  | { readonly status: 'found'; readonly entry: HostAncestryEntry }
  | { readonly status: 'absent' }
  | { readonly status: 'unreadable'; readonly reason: string };

/**
 * Reads one process for the ancestry walk. Injectable so the walk can be
 * unit-tested against fabricated process tables.
 *
 * @public
 */
export type HostAncestryReader = (pid: number) => Promise<HostAncestryLookup>;

/**
 * How a host adapter recognises its host process and the wrappers that may
 * sit between the host and a hook it runs.
 *
 * @public
 */
export interface HostProcessSignature {
  /** A short name for the host, used in `unknown` reasons. */
  readonly hostLabel: string;
  /** Whether this process is the host. */
  isHost(entry: HostAncestryEntry): boolean;
  /**
   * Whether this process may sit between the host and its hook without being
   * the host, such as a shell the host runs the hook command under.
   */
  isIntermediary(entry: HostAncestryEntry): boolean;
  /**
   * Whether an intermediary's command line must be inspected before it is
   * trusted as a wrapper. A `node` process may be the host itself (an
   * npm-installed CLI shows the interpreter as its command name).
   */
  needsArguments?(entry: HostAncestryEntry): boolean;
  /** Whether this process's command line shows it is the host. */
  isHostByArguments?(entry: HostAncestryEntry, args: string): boolean;
}

/**
 * Reads one process's command line, or `undefined` when it cannot be read.
 * Injectable for tests.
 *
 * @public
 */
export type HostArgumentsReader = (pid: number) => Promise<string | undefined>;

/**
 * What a hook recorded about its session's host process.
 *
 * - `identified`: the walk found exactly one host process and confirmed its
 *   identity.
 * - `unknown`: the walk abstained, or detection is not enabled for this host
 *   surface. `reason` says why. Liveness of such a session is unknown, so it
 *   is never retired for host loss (002 §6.3).
 *
 * @public
 */
export type HostProcessEvidence =
  | {
      readonly kind: 'identified';
      readonly pid: number;
      readonly startTime: string;
      /**
       * The host surface whose detector identified the process, such as
       * `claude-code-cli`. Host loss is judged only for a surface on the
       * code-level verified list (002 §6.3).
       */
      readonly surface?: string;
    }
  | { readonly kind: 'unknown'; readonly reason: string };

/**
 * Whether a recorded host process is still running, judged against one
 * process-table reading.
 *
 * @public
 */
export type HostProcessLiveness = 'alive' | 'gone' | 'unknown';

/** Default cap on processes the walk reads in each direction. */
const DEFAULT_MAX_DEPTH = 16;

/** Upper bound on one `ps` run; a hook cannot wait on a wedged reader. */
const PS_TIMEOUT_MS = 1_000;

/**
 * Overall time the walk may take. A hook runs on the session's critical path,
 * so an ancestry walk that has not finished abstains instead of delaying it.
 */
const DEFAULT_BUDGET_MS = 500;

/**
 * Find the host process that owns the calling hook by walking up from
 * `selfPid` (the hook process itself).
 *
 * Never throws: every failure comes back as `unknown` with a reason.
 *
 * @public
 */
export async function detectHostProcess(options: {
  readonly selfPid: number;
  readonly signature: HostProcessSignature;
  readonly read?: HostAncestryReader;
  readonly readArguments?: HostArgumentsReader;
  readonly maxDepth?: number;
  /** Overall time budget in milliseconds; exceeding it records `unknown`. */
  readonly budgetMs?: number;
}): Promise<HostProcessEvidence> {
  const read = options.read ?? readHostAncestryEntry;
  const readArgs = options.readArguments ?? readHostArguments;
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<HostProcessEvidence>((resolve) => {
    timer = setTimeout(() => {
      resolve(
        unknown(
          `the process ancestry walk did not finish within ${String(budgetMs)} ms`,
        ),
      );
    }, budgetMs);
  });
  try {
    return await Promise.race([
      walk(
        options.selfPid,
        options.signature,
        read,
        readArgs,
        options.maxDepth ?? DEFAULT_MAX_DEPTH,
      ).catch((error: unknown) =>
        unknown(`reading the process ancestry failed (${message(error)})`),
      ),
      expired,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Whether `entry` is the host, by command name or, for launchers, by argv. */
async function isHostProcess(
  entry: HostAncestryEntry,
  signature: HostProcessSignature,
  readArgs: HostArgumentsReader,
): Promise<boolean> {
  if (signature.isHost(entry)) return true;
  if (
    signature.needsArguments?.(entry) !== true ||
    signature.isHostByArguments === undefined
  ) {
    return false;
  }
  const args = await readArgs(entry.pid);
  return args !== undefined && signature.isHostByArguments(entry, args);
}

async function walk(
  selfPid: number,
  signature: HostProcessSignature,
  read: HostAncestryReader,
  readArgs: HostArgumentsReader,
  maxDepth: number,
): Promise<HostProcessEvidence> {
  const self = await read(selfPid);
  if (self.status !== 'found') {
    return unknown(
      self.status === 'absent'
        ? `the hook process ${String(selfPid)} could not be found`
        : self.reason,
    );
  }

  // Climb past intermediaries to the first process that is not one.
  let child = self.entry;
  let host: HostAncestryEntry | undefined;
  for (let depth = 0; depth < maxDepth && host === undefined; depth++) {
    const parentPid = child.ppid;
    if (parentPid <= 1) {
      return unknown(
        `the hook's ancestry reached pid ${String(parentPid)} without a ${signature.hostLabel} process (its parent may have exited, or the hook was not run by ${signature.hostLabel})`,
      );
    }
    const lookup = await read(parentPid);
    if (lookup.status === 'absent') {
      return unknown(
        `parent pid ${String(parentPid)} of pid ${String(child.pid)} exited during the walk`,
      );
    }
    if (lookup.status === 'unreadable') return unknown(lookup.reason);
    const parent = lookup.entry;
    if (await isHostProcess(parent, signature, readArgs)) {
      host = parent;
      break;
    }
    if (!signature.isIntermediary(parent)) {
      return unknown(
        `an unrecognised process (${describe(parent)}) sits between the hook and any ${signature.hostLabel} process`,
      );
    }
    child = parent;
  }
  if (host === undefined) {
    return unknown(
      `no ${signature.hostLabel} process within ${String(maxDepth)} ancestors of the hook`,
    );
  }

  // Any second host match anywhere above the first leaves it unclear which
  // one owns the session: a nested host, or a launcher wrapper. The climb
  // does not stop at unrecognised processes.
  let above = host;
  for (let depth = 0; depth < maxDepth; depth++) {
    if (above.ppid <= 1) break;
    const lookup = await read(above.ppid);
    if (lookup.status === 'absent') break;
    if (lookup.status === 'unreadable') return unknown(lookup.reason);
    const ancestor = lookup.entry;
    if (await isHostProcess(ancestor, signature, readArgs)) {
      return unknown(
        `more than one ${signature.hostLabel} process is in the hook's ancestry (${describe(host)} and ${describe(ancestor)}), so the session's host is ambiguous`,
      );
    }
    above = ancestor;
  }

  // Confirm the identity did not change while the walk ran: the candidate
  // still has the same start identity, and the process below it still names
  // it as parent. A changed start identity means the pid now belongs to a
  // different process.
  const again = await read(host.pid);
  if (
    again.status !== 'found' ||
    again.entry.startTime !== host.startTime ||
    !(await isHostProcess(again.entry, signature, readArgs))
  ) {
    return unknown(
      `the ${signature.hostLabel} candidate pid ${String(host.pid)} changed identity or exited during the walk`,
    );
  }
  const below = await read(child.pid);
  if (
    below.status !== 'found' ||
    below.entry.startTime !== child.startTime ||
    below.entry.ppid !== host.pid
  ) {
    return unknown(
      `pid ${String(child.pid)} no longer descends from the ${signature.hostLabel} candidate pid ${String(host.pid)}`,
    );
  }
  return { kind: 'identified', pid: host.pid, startTime: host.startTime };
}

/**
 * Judge a recorded host process against one process-table reading. A pid that
 * now belongs to a process with a different start identity counts as gone: the
 * recorded process exited and the pid was reused. An unsupported reading is
 * `unknown`, never `gone`.
 *
 * @public
 */
export function hostProcessLiveness(
  recorded: { readonly pid: number; readonly startTime: string },
  reading: ProcessTableReading,
): HostProcessLiveness {
  if (!reading.supported) return 'unknown';
  const current = reading.processes.find((p) => p.pid === recorded.pid);
  if (current === undefined) return 'gone';
  return current.startTime === recorded.startTime ? 'alive' : 'gone';
}

/**
 * Parse a Linux `/proc/<pid>/stat` line into an ancestry entry: `comm`
 * (field 2), `ppid` (field 4) and `starttime` (field 22). Fields after `comm`
 * are counted from its last `)`, because `comm` may contain spaces or
 * parentheses.
 *
 * @internal
 */
export function parseProcStatAncestry(
  content: string,
): HostAncestryEntry | undefined {
  const open = content.indexOf('(');
  const close = content.lastIndexOf(')');
  if (open <= 0 || close < open) return undefined;
  const pid = Number(content.slice(0, open).trim());
  const command = content.slice(open + 1, close);
  const rest = content
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  // After ") ": field 3 (state) is index 0, so field N is index N - 3.
  const ppidText = rest[4 - 3];
  const startTime = rest[22 - 3];
  if (ppidText === undefined || startTime === undefined) return undefined;
  const ppid = Number(ppidText);
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (!Number.isInteger(ppid) || ppid < 0 || !/^\d+$/.test(startTime)) {
    return undefined;
  }
  return { pid, ppid, startTime, command };
}

/**
 * Parse `ps -o pid=,ppid=,lstart=,comm=` output for one process (macOS/BSD,
 * `LC_ALL=C`). The `lstart` text is kept exactly as printed, matching the
 * token {@link readProcessTable} records.
 *
 * @internal
 */
export function parsePsAncestryOutput(
  output: string,
): HostAncestryEntry | undefined {
  const match =
    /^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(\S.*?)\s*$/.exec(
      output.split('\n').find((line) => line.trim() !== '') ?? '',
    );
  if (match === null) return undefined;
  const [, pidText, ppidText, startTime, command] = match;
  if (
    pidText === undefined ||
    ppidText === undefined ||
    startTime === undefined ||
    command === undefined
  ) {
    return undefined;
  }
  return { pid: Number(pidText), ppid: Number(ppidText), startTime, command };
}

/**
 * Read one process for the ancestry walk from the platform: `/proc` on Linux,
 * `/bin/ps` on macOS. Other platforms are `unreadable`.
 *
 * @public
 */
export async function readHostAncestryEntry(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<HostAncestryLookup> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { status: 'absent' };
  if (platform === 'linux') {
    let content: string;
    try {
      content = await readFile(`/proc/${String(pid)}/stat`, 'utf8');
    } catch (error) {
      if (hasCode(error, 'ENOENT') || hasCode(error, 'ESRCH')) {
        return { status: 'absent' };
      }
      return {
        status: 'unreadable',
        reason: `could not read /proc/${String(pid)}/stat (${message(error)})`,
      };
    }
    const entry = parseProcStatAncestry(content);
    return entry === undefined
      ? {
          status: 'unreadable',
          reason: `/proc/${String(pid)}/stat had an unexpected shape`,
        }
      : { status: 'found', entry };
  }
  if (platform === 'darwin') return readDarwinAncestryEntry(pid);
  return {
    status: 'unreadable',
    reason: `process ancestry is not available on platform "${platform}"`,
  };
}

function readDarwinAncestryEntry(pid: number): Promise<HostAncestryLookup> {
  return new Promise((resolve) => {
    execFile(
      '/bin/ps',
      ['-p', String(pid), '-o', 'pid=,ppid=,lstart=,comm='],
      {
        env: { ...process.env, LC_ALL: 'C' },
        timeout: PS_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
      },
      (error, stdout) => {
        // `ps -p` exits 1 with no output when the pid does not exist.
        if (error && stdout.trim() === '' && error.code === 1) {
          resolve({ status: 'absent' });
          return;
        }
        if (error) {
          resolve({
            status: 'unreadable',
            reason: `reading pid ${String(pid)} with /bin/ps failed (${error.message})`,
          });
          return;
        }
        const entry = parsePsAncestryOutput(stdout);
        if (entry?.pid === pid) {
          resolve({ status: 'found', entry });
          return;
        }
        resolve({
          status: 'unreadable',
          reason: `/bin/ps output for pid ${String(pid)} had an unexpected shape`,
        });
      },
    );
  });
}

/**
 * Read one process's command line: `/proc/<pid>/cmdline` on Linux, `ps -o
 * args=` on macOS. `undefined` when it cannot be read.
 *
 * @internal
 */
export async function readHostArguments(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (platform === 'linux') {
    try {
      const raw = await readFile(`/proc/${String(pid)}/cmdline`, 'utf8');
      return raw.split('\0').join(' ').trim();
    } catch {
      return undefined;
    }
  }
  if (platform === 'darwin') {
    return new Promise((resolve) => {
      execFile(
        '/bin/ps',
        ['-p', String(pid), '-o', 'args='],
        {
          env: { ...process.env, LC_ALL: 'C' },
          timeout: PS_TIMEOUT_MS,
          maxBuffer: 256 * 1024,
        },
        (error, stdout) => {
          resolve(error ? undefined : stdout.trim());
        },
      );
    });
  }
  return undefined;
}

/** The command's base name, for matching and for reasons. @internal */
export function commandName(entry: HostAncestryEntry): string {
  return path.basename(entry.command);
}

function describe(entry: HostAncestryEntry): string {
  return `${commandName(entry)}, pid ${String(entry.pid)}`;
}

function unknown(reason: string): HostProcessEvidence {
  return { kind: 'unknown', reason };
}

function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
