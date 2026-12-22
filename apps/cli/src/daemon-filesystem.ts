/**
 * Filesystem calls on monitor, heartbeat and bundled-source paths can hang
 * indefinitely. The daemon delegates them to bounded pools of child processes.
 * A completed scan publishes results only after its last chunk. A timed-out
 * child leaves live capacity immediately, and its admission keys stay isolated
 * until exit.
 */
import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import timers from 'node:timers';
import { fileURLToPath } from 'node:url';
import { hasMagic } from 'glob';
import {
  sendVerifiedSignal,
  type MonitorFileAccess,
  type ObservationContext,
  type ObservationResult,
  type ParseOutcome,
} from '@agentmonitors/core';
import {
  filesystemProgress,
  filesystemReply,
  filesystemStarted,
  HELPER_ANNOUNCE_START_FLAG,
  type ChannelAliasResult,
  type ChannelBinding,
  type FilesystemRequest,
  type FilesystemResults,
} from './daemon-filesystem-protocol.js';

const LOOKUP_INACTIVITY_MS = 1_000;
/**
 * Time allowed for a new helper's first message, which a loaded or throttled
 * host can take seconds to produce. No lookup is running yet, so the
 * inactivity budget starts at that message instead (008 §3.4).
 * @internal
 */
export const HELPER_STARTUP_MS = 30_000;
/**
 * Inactivity budget for one isolated source observation. The helper reports
 * progress after each glob expansion and each file it samples, so a large but
 * healthy tree keeps its observation alive; this bounds a stall, not the
 * whole pass. There is no total elapsed bound: each progress report is a
 * completed filesystem step over a finite match set.
 * @internal
 */
export const SOURCE_OBSERVE_INACTIVITY_MS = 10_000;
const MAX_PER_DIRECTORY = 32;
const MAX_PENDING = 128;

interface Lookup {
  /** Admission keys; a job conflicts with any job sharing one. */
  directories: readonly string[];
  request: FilesystemRequest;
  timeoutMs: number;
  deadline: number;
  timer?: NodeJS.Timeout;
  scan?: FilesystemResults['scan'];
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface Helper {
  child: ChildProcess;
  /** Set by the first message: the process has started. */
  started: boolean;
  lookup?: Lookup;
}

class FilesystemPool {
  private readonly live = new Set<Helper>();
  private readonly retired = new Map<Helper, readonly string[]>();
  private readonly pending = new Set<Lookup>();
  private closed = false;

  constructor(
    private readonly capacity: number,
    private readonly unreapedLimit: number,
  ) {}

  request<T extends FilesystemRequest>(
    directory: string | readonly string[] | undefined,
    request: T,
    timeoutMs = LOOKUP_INACTIVITY_MS,
  ): Promise<FilesystemResults[T['kind']]> {
    if (this.closed)
      return Promise.reject(new Error('Filesystem lookup stopped'));
    const directories =
      directory === undefined
        ? []
        : typeof directory === 'string'
          ? [directory]
          : [...new Set(directory)];
    if (
      this.pending.size >= MAX_PENDING ||
      directories.some(
        (key) =>
          [...this.pending].filter((lookup) => lookup.directories.includes(key))
            .length >= MAX_PER_DIRECTORY,
      )
    ) {
      return Promise.reject(new Error('Filesystem lookup capacity exceeded'));
    }
    return new Promise<unknown>((resolve, reject) => {
      this.pending.add({
        directories,
        request,
        timeoutMs,
        deadline: 0,
        ...(request.kind === 'scan'
          ? { scan: { monitors: [], errors: [], duplicateIds: [] } }
          : {}),
        resolve,
        reject,
      });
      this.dispatch();
    }) as Promise<FilesystemResults[T['kind']]>;
  }

  private touch(helper: Helper, lookup: Lookup): void {
    timers.clearTimeout(lookup.timer);
    const budgetMs = helper.started ? lookup.timeoutMs : HELPER_STARTUP_MS;
    lookup.deadline = performance.now() + budgetMs;
    // The inactivity budget is independent of the monitor scheduling clock.
    lookup.timer = timers.setTimeout(() => {
      this.expire(helper, lookup);
    }, budgetMs);
  }

  private expire(helper: Helper, lookup: Lookup): void {
    this.retire(helper);
    const job =
      lookup.request.kind === 'observe'
        ? `${lookup.request.source} observation`
        : `Filesystem ${lookup.request.kind} lookup`;
    let message = `${job} timed out`;
    if (!helper.started)
      message = `${job} timed out: its helper did not start within ${String(HELPER_STARTUP_MS)} ms`;
    else if (lookup.request.kind === 'observe')
      message = `${job} timed out after ${String(lookup.timeoutMs)} ms without progress; its helper was stopped`;
    this.reject(lookup, new Error(message));
    this.dispatch();
  }

  private finish(lookup: Lookup): boolean {
    timers.clearTimeout(lookup.timer);
    return this.pending.delete(lookup);
  }

  private reject(lookup: Lookup, error: Error): void {
    if (this.finish(lookup)) lookup.reject(error);
  }

  private retire(helper: Helper): void {
    if (!this.live.delete(helper)) return;
    const { child, lookup } = helper;
    if (child.pid !== undefined && lookup)
      this.retired.set(helper, lookup.directories);
    delete helper.lookup;
    if (child.connected) child.disconnect();
    void sendVerifiedSignal(
      { kind: 'spawned-process', handle: child },
      'SIGKILL',
      { action: 'terminate daemon filesystem lookup' },
    ).catch((error: unknown) => {
      console.error('Could not terminate daemon filesystem lookup:', error);
    });
  }

  private spawn(): Helper {
    const child = fork(
      fileURLToPath(
        new URL('../dist/daemon-filesystem-worker.cjs', import.meta.url),
      ),
      [HELPER_ANNOUNCE_START_FLAG],
      {
        execArgv: [],
        env: {},
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    );
    const helper: Helper = { child, started: false };
    child.on('error', (error) => {
      if (helper.lookup) this.reject(helper.lookup, error);
      this.retire(helper);
      this.dispatch();
    });
    child.on('exit', () => {
      this.live.delete(helper);
      this.retired.delete(helper);
      if (helper.lookup)
        this.reject(
          helper.lookup,
          new Error('Filesystem lookup process exited'),
        );
      this.dispatch();
    });
    child.on('message', (message: unknown) => {
      const firstMessage = !helper.started;
      const lookup = helper.lookup;
      if (lookup && performance.now() >= lookup.deadline) {
        this.expire(helper, lookup);
        return;
      }
      helper.started = true;
      if (!lookup) return;
      if (firstMessage) this.touch(helper, lookup);
      if (filesystemStarted.safeParse(message).success) return;
      const progress = filesystemProgress.safeParse(message);
      if (progress.success) {
        const outcome = progress.data.outcome as ParseOutcome | undefined;
        if (lookup.scan) {
          if (outcome?.ok) lookup.scan.monitors.push(outcome);
          else if (outcome) lookup.scan.errors.push(outcome);
        }
        this.touch(helper, lookup);
        return;
      }

      const parsed = filesystemReply.safeParse(message);
      if (!parsed.success || (parsed.data.ok && parsed.data.abandon))
        this.retire(helper);
      else delete helper.lookup;

      if (!this.finish(lookup)) return;
      if (!parsed.success) {
        lookup.reject(new Error('Invalid filesystem lookup reply'));
      } else if (!parsed.data.ok) {
        const { error, code, stack } = parsed.data;
        lookup.reject(
          Object.assign(
            new Error(error),
            code === undefined ? {} : { code },
            stack === undefined ? {} : { stack },
          ),
        );
      } else if (lookup.scan) {
        if (!Array.isArray(parsed.data.value)) {
          lookup.reject(new Error('Invalid filesystem scan reply'));
        } else {
          lookup.scan.duplicateIds = parsed.data
            .value as FilesystemResults['scan']['duplicateIds'];
          lookup.resolve(lookup.scan);
        }
      } else lookup.resolve(parsed.data.value);
      this.dispatch();
    });
    child.unref();
    this.live.add(helper);
    return helper;
  }

  private dispatch(): void {
    if (this.closed) return;
    const busy = [...this.live].flatMap((helper) =>
      helper.lookup ? [helper.lookup] : [],
    );
    for (const lookup of this.pending) {
      if (busy.includes(lookup)) continue;
      const shares = (keys: readonly string[]) =>
        keys.some((key) => lookup.directories.includes(key));
      if (
        this.retired.size >= this.unreapedLimit ||
        [...this.retired.values()].some(shares)
      ) {
        this.reject(
          lookup,
          new Error('Filesystem lookup is waiting for a stalled child to exit'),
        );
        continue;
      }
      if (busy.some((running) => shares(running.directories))) continue;
      // Reserve room for every running child to retire, if they all get stuck.
      if (this.retired.size + busy.length >= this.unreapedLimit) continue;
      let helper = [...this.live].find((entry) => !entry.lookup);
      try {
        if (!helper) {
          if (this.live.size >= this.capacity) continue;
          helper = this.spawn();
        }
        const active = helper;
        active.lookup = lookup;
        this.touch(active, lookup);
        active.child.send(lookup.request, (error) => {
          if (error && active.lookup === lookup) {
            this.reject(lookup, error);
            this.retire(active);
            this.dispatch();
          }
        });
        busy.push(lookup);
      } catch (error) {
        this.reject(
          lookup,
          error instanceof Error ? error : new Error(String(error)),
        );
        if (helper) this.retire(helper);
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const helper of this.live) this.retire(helper);
    for (const lookup of this.pending)
      this.reject(lookup, new Error('Filesystem lookup stopped'));
  }
}

/**
 * Runs a bundled source's whole `observe()` outside the daemon process. A
 * rejection is an ordinary errored observation: the runtime keeps the prior
 * source checkpoint and materializes no event (002 §2.1).
 * @internal
 */
export interface IsolatedSourceObservation {
  observe(
    source: 'file-fingerprint',
    config: Record<string, unknown>,
    context: ObservationContext,
  ): Promise<ObservationResult>;
}

function patterns(value: unknown): string[] | undefined {
  if (typeof value === 'string') return [value];
  return Array.isArray(value) &&
    value.every((entry): entry is string => typeof entry === 'string')
    ? value
    : undefined;
}

/**
 * The directory a glob starts walking: its longest prefix of non-magic
 * segments, resolved against `cwd`. A pattern with no magic names one file
 * and is keyed by that file's parent directory.
 */
function globBase(
  pattern: string,
  cwd: string | undefined,
): string | undefined {
  const segments = pattern.split('/');
  const fixed: string[] = [];
  for (const segment of segments) {
    if (hasMagic(segment, { magicalBraces: true })) break;
    fixed.push(segment);
  }
  if (fixed.length === segments.length) fixed.pop();
  const prefix = fixed.join('/');
  if (path.isAbsolute(pattern))
    return path.resolve(prefix === '' ? path.parse(pattern).root : prefix);
  return cwd === undefined ? undefined : path.resolve(cwd, prefix);
}

/**
 * Admission keys for a file-fingerprint observation: the static base
 * directory of every glob and ignore pattern, resolved as the source resolves
 * them. An absolute pattern into another mount is keyed by that mount's path,
 * not by the workspace, so a stall there does not hold sibling monitors.
 */
function observeDirectories(
  config: Record<string, unknown>,
  workspacePath: string | undefined,
): string[] {
  const cwd = config['cwd'];
  const globCwd =
    typeof cwd !== 'string'
      ? workspacePath
      : path.isAbsolute(cwd) || workspacePath === undefined
        ? cwd
        : path.resolve(workspacePath, cwd);
  const globs = patterns(config['globs']);
  // An invalid scope fails in the helper before touching the filesystem.
  if (!globs) return globCwd === undefined ? [] : [path.resolve(globCwd)];
  return [...globs, ...(patterns(config['ignore']) ?? [])].flatMap(
    (pattern) => globBase(pattern, globCwd) ?? [],
  );
}

/** Filesystem boundary for a single daemon lifetime. @internal */
export class DaemonFilesystem
  implements MonitorFileAccess, IsolatedSourceObservation
{
  private readonly monitors = new FilesystemPool(4, 16);
  private readonly heartbeats = new FilesystemPool(1, 8);
  private readonly sources = new FilesystemPool(4, 16);

  scan(monitorsDir: string, _workspacePath?: string) {
    return this.monitors.request(path.resolve(monitorsDir), {
      kind: 'scan',
      path: monitorsDir,
    });
  }

  async parse(
    filePath: string,
    _workspacePath?: string,
  ): Promise<FilesystemResults['parse']> {
    try {
      return await this.monitors.request(path.dirname(path.resolve(filePath)), {
        kind: 'parse',
        path: filePath,
      });
    } catch (error) {
      return {
        ok: false,
        filePath,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async stat(
    filePath: string,
    _workspacePath?: string,
  ): Promise<FilesystemResults['stat']> {
    try {
      return await this.monitors.request(path.dirname(path.resolve(filePath)), {
        kind: 'stat',
        path: filePath,
      });
    } catch {
      return 'other';
    }
  }

  async matchChannelAliases(
    records: ChannelBinding[],
    binding: ChannelBinding,
  ): Promise<ChannelAliasResult | undefined> {
    try {
      return await this.heartbeats.request(undefined, {
        kind: 'channel-bindings',
        records,
        binding,
      });
    } catch {
      return undefined;
    }
  }

  observe(
    source: 'file-fingerprint',
    config: Record<string, unknown>,
    { previousState, now, workspacePath }: ObservationContext,
  ): Promise<ObservationResult> {
    return this.sources.request(
      observeDirectories(config, workspacePath),
      {
        kind: 'observe',
        source,
        config,
        context: {
          previousState,
          now,
          ...(workspacePath === undefined ? {} : { workspacePath }),
        },
      },
      SOURCE_OBSERVE_INACTIVITY_MS,
    );
  }

  close(): void {
    this.monitors.close();
    this.heartbeats.close();
    this.sources.close();
  }
}
