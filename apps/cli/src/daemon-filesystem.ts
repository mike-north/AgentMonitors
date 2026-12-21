/**
 * Filesystem calls on monitor, heartbeat and bundled-source paths can hang
 * indefinitely. The daemon delegates them to bounded pools of child processes.
 * A completed scan publishes results only after its last chunk. A timed-out
 * child leaves live capacity immediately, and its directory stays isolated
 * until exit.
 */
import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import timers from 'node:timers';
import { fileURLToPath } from 'node:url';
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
  type ChannelAliasResult,
  type ChannelBinding,
  type FilesystemRequest,
  type FilesystemResults,
} from './daemon-filesystem-protocol.js';

const LOOKUP_INACTIVITY_MS = 1_000;
/**
 * Elapsed budget for one isolated source observation. The helper reports no
 * progress while it observes, so this bounds the whole call. It is far above
 * a healthy glob, stat and hash pass and exists to bound stalls, not to pace
 * hashing throughput.
 * @internal
 */
export const SOURCE_OBSERVE_DEADLINE_MS = 10_000;
const MAX_PER_DIRECTORY = 32;
const MAX_PENDING = 128;

interface Lookup {
  directory: string | undefined;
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
  lookup?: Lookup;
}

class FilesystemPool {
  private readonly live = new Set<Helper>();
  private readonly retired = new Map<Helper, string | undefined>();
  private readonly pending = new Set<Lookup>();
  private closed = false;

  constructor(
    private readonly capacity: number,
    private readonly unreapedLimit: number,
  ) {}

  request<T extends FilesystemRequest>(
    directory: string | undefined,
    request: T,
    timeoutMs = LOOKUP_INACTIVITY_MS,
  ): Promise<FilesystemResults[T['kind']]> {
    if (this.closed)
      return Promise.reject(new Error('Filesystem lookup stopped'));
    if (
      this.pending.size >= MAX_PENDING ||
      (directory !== undefined &&
        [...this.pending].filter((lookup) => lookup.directory === directory)
          .length >= MAX_PER_DIRECTORY)
    ) {
      return Promise.reject(new Error('Filesystem lookup capacity exceeded'));
    }
    return new Promise<unknown>((resolve, reject) => {
      this.pending.add({
        directory,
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
    lookup.deadline = performance.now() + lookup.timeoutMs;
    // The elapsed I/O budget is independent of the monitor scheduling clock.
    lookup.timer = timers.setTimeout(() => {
      this.expire(helper, lookup);
    }, lookup.timeoutMs);
  }

  private expire(helper: Helper, lookup: Lookup): void {
    this.retire(helper);
    this.reject(
      lookup,
      new Error(
        lookup.request.kind === 'observe'
          ? `${lookup.request.source} observation timed out after ${String(lookup.timeoutMs)} ms; its helper was stopped`
          : `Filesystem ${lookup.request.kind} lookup timed out`,
      ),
    );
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
      this.retired.set(helper, lookup.directory);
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
      [],
      {
        execArgv: [],
        env: {},
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    );
    const helper: Helper = { child };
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
      const lookup = helper.lookup;
      if (!lookup) return;
      if (performance.now() >= lookup.deadline) {
        this.expire(helper, lookup);
        return;
      }
      if (lookup.scan) {
        const progress = filesystemProgress.safeParse(message);
        if (progress.success) {
          const outcome = progress.data.outcome as ParseOutcome | undefined;
          if (outcome?.ok) lookup.scan.monitors.push(outcome);
          else if (outcome) lookup.scan.errors.push(outcome);
          this.touch(helper, lookup);
          return;
        }
      }

      const parsed = filesystemReply.safeParse(message);
      if (!parsed.success || (parsed.data.ok && parsed.data.abandon))
        this.retire(helper);
      else delete helper.lookup;

      if (!this.finish(lookup)) return;
      if (!parsed.success) {
        lookup.reject(new Error('Invalid filesystem lookup reply'));
      } else if (!parsed.data.ok) {
        lookup.reject(new Error(parsed.data.error));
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
      const { directory } = lookup;
      if (
        this.retired.size >= this.unreapedLimit ||
        (directory !== undefined &&
          [...this.retired.values()].includes(directory))
      ) {
        this.reject(
          lookup,
          new Error('Filesystem lookup is waiting for a stalled child to exit'),
        );
        continue;
      }
      if (
        directory !== undefined &&
        busy.some((running) => running.directory === directory)
      )
        continue;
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

/**
 * Admission key for a file-fingerprint observation: the directory its
 * relative globs resolve against, as the source itself resolves it.
 */
function observeDirectory(
  config: Record<string, unknown>,
  workspacePath: string | undefined,
): string | undefined {
  const cwd = config['cwd'];
  if (typeof cwd !== 'string') return workspacePath;
  if (path.isAbsolute(cwd)) return cwd;
  return workspacePath === undefined
    ? undefined
    : path.resolve(workspacePath, cwd);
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
      observeDirectory(config, workspacePath),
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
      SOURCE_OBSERVE_DEADLINE_MS,
    );
  }

  close(): void {
    this.monitors.close();
    this.heartbeats.close();
    this.sources.close();
  }
}
