/**
 * Read inherited command ownership and the optional watchdog role without exposing
 * other process environment values. A random
 * daemon-life marker survives fork/exec and re-sessioning; erasing it while
 * detaching is the explicit containment escape. These are reliability marks,
 * not an authentication boundary against code running as the same OS user.
 */
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { readDarwinCommandMarks } from './darwin-command-marks.js';
import {
  parseProcStat,
  readProcessTable,
  type ProcessIdentityRecord,
} from './process-table.js';

/** Environment key reserved for daemon command ownership. @public */
export const COMMAND_LIFE_ENV = 'AGENTMONITORS_COMMAND_LIFE';

/** Bound status-query argv below macOS ARG_MAX, independently of survivor count. */
const DARWIN_STATUS_BATCH_SIZE = 2048;

/** A stalled system utility must not stall command cleanup in production. */
const SYSTEM_READ_TIMEOUT_MS = 5_000;

/** Deadline per macOS boot or status subprocess. @internal */
export interface ISystemReadOptions {
  /** Null leaves deadline enforcement to the caller. */
  readonly timeoutMs?: number | null;
}

/** A missing mark is distinct from an unreadable mark. @internal */
export type CommandMarks =
  | {
      readonly supported: true;
      readonly marks: ReadonlyMap<number, string>;
      /** A role can only withhold cleanup; it never supplies ownership or signal authority. */
      readonly watchdogs?: ReadonlySet<number>;
      readonly unreadable?: readonly number[];
      /** Candidate-local vnode proofs; absent on the unchanged Linux/envp paths. */
      readonly vnodes?: ReadonlySet<number>;
      /** A bounded reason for each failed fallback, without exposing descriptors or envp. */
      readonly unreadableReasons?: ReadonlyMap<number, string>;
      /** Why environment evidence is unavailable; never substitute argv evidence. */
      readonly unreadableReason?: string;
    }
  | { readonly supported: false; readonly reason: string };

/** Owns the direct subprocess and keeps its output out of failure diagnostics. */
function systemRead(
  file: string,
  args: string[],
  { timeoutMs = SYSTEM_READ_TIMEOUT_MS }: ISystemReadOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        env: { ...process.env, LC_ALL: 'C' },
        timeout: timeoutMs ?? 0,
        killSignal: 'SIGKILL',
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error)
          reject(
            new Error(
              `Ownership identity query failed (${String(error.code ?? 'unknown')})`,
            ),
          );
        else resolve(stdout);
      },
    );
  });
}

/** Boot identity prevents Linux start ticks or old numeric identifiers crossing boots. @internal */
export async function readBootIdentity(
  options?: ISystemReadOptions,
): Promise<string | undefined> {
  try {
    if (process.platform === 'linux')
      return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    if (process.platform === 'darwin')
      return (
        await systemRead('/usr/sbin/sysctl', ['-n', 'kern.boottime'], options)
      ).trim();
  } catch {
    /* Missing evidence always withholds cleanup, never guesses a boot. */
  }
  return undefined;
}

/** Read only reserved ownership metadata; no unrelated environment values escape. @internal */
export async function readCommandMarks(
  pids: readonly number[],
): Promise<CommandMarks> {
  const marks = new Map<number, string>();
  if (pids.length === 0) return { supported: true, marks };
  if (process.platform === 'darwin') return readDarwinCommandMarks(pids);
  if (process.platform !== 'linux')
    return {
      supported: false,
      reason: 'Command ownership marks are unavailable on this platform',
    };
  const unreadable: number[] = [];
  const watchdogs = new Set<number>();
  // Bound filesystem work and descriptors independently of the host's process count.
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(16, pids.length) }, async () => {
      while (next < pids.length) {
        const pid = pids[next++];
        if (pid === undefined) continue;
        try {
          const directory = `/proc/${String(pid)}`;
          if ((await stat(directory)).uid !== process.getuid?.()) continue;
          const entries = (
            await readFile(`${directory}/environ`, 'utf8')
          ).split('\0');
          const entry = entries.find((value) =>
            value.startsWith(`${COMMAND_LIFE_ENV}=`),
          );
          if (entry !== undefined)
            marks.set(pid, entry.slice(COMMAND_LIFE_ENV.length + 1));
          if (entries.includes('AGENTMONITORS_COMMAND_ROLE=watchdog'))
            watchdogs.add(pid);
        } catch (error) {
          if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            (error.code === 'ENOENT' || error.code === 'ESRCH')
          )
            continue;
          unreadable.push(pid);
        }
      }
    }),
  );
  return { supported: true, marks, unreadable, watchdogs };
}

/** Whether the recorded incarnation has demonstrably stopped executing. @internal */
export type CommandTerminalEvidence = 'terminated' | 'running' | 'unavailable';

/**
 * Confirm a macOS signal batch with one bounded status query. Missing ps rows
 * are uncertainty until a fresh identity table proves absence or replacement;
 * accepting SIGKILL alone never counts as termination. @internal
 */
export async function readDarwinCommandTerminals(
  records: readonly ProcessIdentityRecord[],
  options?: ISystemReadOptions,
): Promise<ReadonlyMap<number, CommandTerminalEvidence>> {
  const states = new Map<number, CommandTerminalEvidence>();
  if (records.length === 0) return states;
  const table = await readProcessTable();
  if (table.supported) {
    const current = new Map(
      table.processes.map((record) => [record.pid, record]),
    );
    for (const record of records) {
      if (current.get(record.pid)?.startTime !== record.startTime)
        states.set(record.pid, 'terminated');
    }
  }
  const remaining = records.filter((record) => !states.has(record.pid));
  const byPid = new Map(records.map((record) => [record.pid, record]));
  // Keep each native argv below ARG_MAX even on hosts with thousands of survivors.
  for (
    let offset = 0;
    offset < remaining.length;
    offset += DARWIN_STATUS_BATCH_SIZE
  ) {
    try {
      const output = await systemRead(
        '/bin/ps',
        [
          '-p',
          remaining
            .slice(offset, offset + DARWIN_STATUS_BATCH_SIZE)
            .map((record) => record.pid)
            .join(','),
          '-o',
          'pid=,stat=,lstart=',
        ],
        options,
      );
      for (const line of output.split('\n')) {
        const match = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
        const record = byPid.get(Number(match?.[1]));
        if (record && match?.[2] && match[3])
          states.set(
            record.pid,
            match[3] !== record.startTime || /^[ZXx]/.test(match[2])
              ? 'terminated'
              : 'running',
          );
      }
    } catch {
      // ps exits nonzero when every requested process has already disappeared.
      // A new identity reading below distinguishes that from a reader failure.
    }
  }
  if (states.size < records.length) {
    const fresh = await readProcessTable();
    const current = new Map(
      fresh.supported
        ? fresh.processes.map((record) => [record.pid, record])
        : [],
    );
    for (const record of records) {
      if (!states.has(record.pid))
        states.set(
          record.pid,
          fresh.supported &&
            current.get(record.pid)?.startTime !== record.startTime
            ? 'terminated'
            : 'unavailable',
        );
    }
  }
  return states;
}

/**
 * A delivered SIGKILL alone is not a reap receipt: an uninterruptible process
 * can retain a pending signal. Confirm absence, a changed incarnation, or a
 * terminal zombie/dead state from one read, without sending more signals.
 * Re-reads of a still-running target are the caller's bounded decision.
 * @internal
 */
export async function readCommandTerminal(
  record: ProcessIdentityRecord,
  options?: ISystemReadOptions,
): Promise<CommandTerminalEvidence> {
  try {
    const reading = await readProcessTable();
    if (!reading.supported) return 'unavailable';
    const current = reading.processes.find((p) => p.pid === record.pid);
    if (current?.startTime !== record.startTime) return 'terminated';
    if (process.platform === 'linux') {
      const stat = await readFile(`/proc/${String(record.pid)}/stat`, 'utf8');
      const identity = parseProcStat(stat);
      if (identity === undefined) return 'unavailable';
      if (identity.startTime !== record.startTime) return 'terminated';
      const state = stat
        .slice(stat.lastIndexOf(')') + 1)
        .trim()
        .split(/\s+/)[0];
      return /^[ZXx]$/.test(state ?? '') ? 'terminated' : 'running';
    }
    if (process.platform === 'darwin') {
      const output = await systemRead(
        '/bin/ps',
        ['-p', String(record.pid), '-o', 'stat=,lstart='],
        options,
      );
      const match = /^\s*(\S+)\s+(.+?)\s*$/.exec(output);
      if (match?.[1] === undefined || match[2] === undefined)
        return 'unavailable';
      if (match[2] !== record.startTime) return 'terminated';
      return /^[ZXx]/.test(match[1]) ? 'terminated' : 'running';
    }
  } catch {
    // A process may have exited during its status read. Only a new identity
    // reading can turn that query failure into positive termination evidence.
    const fresh = await readProcessTable();
    if (
      fresh.supported &&
      !fresh.processes.some(
        (p) => p.pid === record.pid && p.startTime === record.startTime,
      )
    )
      return 'terminated';
  }
  return 'unavailable';
}
