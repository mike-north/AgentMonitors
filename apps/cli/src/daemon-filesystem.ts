/**
 * Filesystem calls on monitor and heartbeat paths can hang indefinitely. The
 * daemon delegates them to bounded pools of child processes. A completed scan
 * publishes results only after its last chunk. A timed-out child leaves live
 * capacity immediately, and its directory or mount stays isolated until exit.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  sendVerifiedSignal,
  type MonitorFileAccess,
  type ParseOutcome,
} from '@agentmonitors/core';
import { MonitorLookupScope } from './daemon-monitor-scope.js';
import {
  filesystemProgress,
  filesystemReply,
  type ChannelAliasResult,
  type ChannelBinding,
  type FilesystemRequest,
  type FilesystemResults,
} from './daemon-filesystem-protocol.js';

const LOOKUP_INACTIVITY_MS = 1_000;
const MAX_PER_DIRECTORY = 32;
const MAX_PENDING = 128;

interface Lookup {
  scopes: Set<string>;
  request: FilesystemRequest;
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

function overlaps(left: Set<string>, right: Set<string>): boolean {
  return [...left].some((scope) => right.has(scope));
}

class FilesystemPool {
  private readonly live = new Set<Helper>();
  private readonly retired = new Map<Helper, Set<string>>();
  private readonly pending = new Set<Lookup>();
  private closed = false;

  constructor(
    private readonly capacity: number,
    private readonly unreapedLimit: number,
  ) {}

  request<T extends FilesystemRequest>(
    scopes: Set<string>,
    request: T,
  ): Promise<FilesystemResults[T['kind']]> {
    if (this.closed)
      return Promise.reject(new Error('Filesystem lookup stopped'));
    if (
      this.pending.size >= MAX_PENDING ||
      [...this.pending].filter((lookup) => overlaps(scopes, lookup.scopes))
        .length >= MAX_PER_DIRECTORY
    ) {
      return Promise.reject(new Error('Filesystem lookup capacity exceeded'));
    }
    return new Promise<unknown>((resolve, reject) => {
      this.pending.add({
        scopes,
        request,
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
    clearTimeout(lookup.timer);
    lookup.deadline = performance.now() + LOOKUP_INACTIVITY_MS;
    lookup.timer = setTimeout(() => {
      this.expire(helper, lookup);
    }, LOOKUP_INACTIVITY_MS);
  }

  private expire(helper: Helper, lookup: Lookup): void {
    this.retire(helper);
    this.reject(
      lookup,
      new Error(`Filesystem ${lookup.request.kind} lookup timed out`),
    );
    this.dispatch();
  }

  private finish(lookup: Lookup): boolean {
    clearTimeout(lookup.timer);
    return this.pending.delete(lookup);
  }

  private reject(lookup: Lookup, error: Error): void {
    if (this.finish(lookup)) lookup.reject(error);
  }

  private retire(helper: Helper): void {
    if (!this.live.delete(helper)) return;
    const { child, lookup } = helper;
    if (child.pid !== undefined && lookup)
      this.retired.set(helper, lookup.scopes);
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
      if (
        this.retired.size >= this.unreapedLimit ||
        [...this.retired.values()].some((scopes) =>
          overlaps(scopes, lookup.scopes),
        )
      ) {
        this.reject(
          lookup,
          new Error('Filesystem lookup is waiting for a stalled child to exit'),
        );
        continue;
      }
      if (busy.some((running) => overlaps(running.scopes, lookup.scopes)))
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

/** Filesystem boundary for a single daemon lifetime. @internal */
export class DaemonFilesystem implements MonitorFileAccess {
  private readonly monitors = new FilesystemPool(4, 16);
  private readonly heartbeats = new FilesystemPool(1, 8);
  private readonly monitorScopes = new MonitorLookupScope();

  scan(monitorsDir: string, _workspacePath?: string) {
    return this.monitors.request(
      this.monitorScopes.forPath('scan', monitorsDir),
      {
        kind: 'scan',
        path: monitorsDir,
      },
    );
  }

  async parse(
    filePath: string,
    _workspacePath?: string,
  ): Promise<FilesystemResults['parse']> {
    try {
      return await this.monitors.request(
        this.monitorScopes.forPath('parse', filePath),
        {
          kind: 'parse',
          path: filePath,
        },
      );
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
      return await this.monitors.request(
        this.monitorScopes.forPath('stat', filePath),
        {
          kind: 'stat',
          path: filePath,
        },
      );
    } catch {
      return 'other';
    }
  }

  async matchChannelAliases(
    records: ChannelBinding[],
    binding: ChannelBinding,
  ): Promise<ChannelAliasResult | undefined> {
    try {
      // The idle check submits one batch at a time. Retired workers must
      // release capacity for later batches to inspect independent bindings.
      return await this.heartbeats.request(new Set(), {
        kind: 'channel-bindings',
        records,
        binding,
      });
    } catch {
      return undefined;
    }
  }

  close(): void {
    this.monitors.close();
    this.heartbeats.close();
  }
}
