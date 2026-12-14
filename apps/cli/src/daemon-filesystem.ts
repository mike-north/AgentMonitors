/**
 * Filesystem calls on monitor and heartbeat paths can hang indefinitely. The
 * daemon submits fixed operations to killable children, with bounded admission
 * and deadlines. A stalled workspace leaves other workspace slots available.
 * Timed-out children are disconnected and killed through their live handles.
 * Even a child stuck in a kernel wait cannot keep the daemon process open.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  sendVerifiedSignal,
  type MonitorFileAccess,
} from '@agentmonitors/core';
import {
  filesystemReply,
  type ChannelBinding,
  type FilesystemRequest,
  type FilesystemResults,
} from './daemon-filesystem-protocol.js';

const LOOKUP_TIMEOUT_MS = 1_000;
const MAX_PER_WORKSPACE = 32;
const MAX_PENDING = 128;

interface Lookup {
  workspace: string;
  request: FilesystemRequest;
  deadline: number;
  timer: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface Helper {
  child: ChildProcess;
  lookup?: Lookup;
  dyingWorkspace?: string;
  retiring?: boolean;
}

class FilesystemPool {
  private readonly helpers = new Set<Helper>();
  private readonly pending = new Set<Lookup>();
  private closed = false;

  constructor(private readonly capacity: number) {}

  request<T extends FilesystemRequest>(
    workspace: string,
    request: T,
  ): Promise<FilesystemResults[T['kind']]> {
    if (this.closed)
      return Promise.reject(new Error('Filesystem lookup stopped'));
    if (
      this.pending.size >= MAX_PENDING ||
      [...this.pending].filter((lookup) => lookup.workspace === workspace)
        .length >= MAX_PER_WORKSPACE
    ) {
      return Promise.reject(new Error('Filesystem lookup capacity exceeded'));
    }
    return new Promise<unknown>((resolve, reject) => {
      const lookup: Lookup = {
        workspace,
        request,
        deadline: performance.now() + LOOKUP_TIMEOUT_MS,
        timer: setTimeout(() => {
          this.expire(lookup);
        }, LOOKUP_TIMEOUT_MS),
        resolve,
        reject,
      };
      this.pending.add(lookup);
      this.dispatch();
    }) as Promise<FilesystemResults[T['kind']]>;
  }

  private expire(lookup: Lookup): void {
    const helper = [...this.helpers].find((entry) => entry.lookup === lookup);
    if (helper) this.retire(helper);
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
    if (helper.retiring) return;
    helper.retiring = true;
    if (helper.lookup) helper.dyingWorkspace = helper.lookup.workspace;
    delete helper.lookup;
    const { child } = helper;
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
      if (child.pid === undefined) this.helpers.delete(helper);
      this.dispatch();
    });
    child.on('exit', () => {
      this.helpers.delete(helper);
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
        this.expire(lookup);
        return;
      }
      const parsed = filesystemReply.safeParse(message);
      if (!parsed.success || (parsed.data.ok && parsed.data.abandon))
        this.retire(helper);
      else delete helper.lookup;

      if (!this.finish(lookup)) return;
      if (!parsed.success)
        lookup.reject(new Error('Invalid filesystem lookup reply'));
      else if (parsed.data.ok) lookup.resolve(parsed.data.value);
      else lookup.reject(new Error(parsed.data.error));
      this.dispatch();
    });
    child.unref();
    this.helpers.add(helper);
    return helper;
  }

  private dispatch(): void {
    if (this.closed) return;
    const busy = new Set(
      [...this.helpers].flatMap((helper) => {
        const workspace = helper.lookup?.workspace ?? helper.dyingWorkspace;
        return workspace === undefined ? [] : [workspace];
      }),
    );
    for (const lookup of this.pending) {
      if (busy.has(lookup.workspace)) continue;
      if (performance.now() >= lookup.deadline) {
        this.reject(
          lookup,
          new Error(`Filesystem ${lookup.request.kind} lookup timed out`),
        );
        continue;
      }
      let helper = [...this.helpers].find(
        (entry) => !entry.retiring && !entry.lookup,
      );
      if (!helper) {
        if (this.helpers.size >= this.capacity) break;
        try {
          helper = this.spawn();
        } catch (error) {
          this.reject(
            lookup,
            error instanceof Error ? error : new Error(String(error)),
          );
          continue;
        }
      }
      const active = helper;
      active.lookup = lookup;
      busy.add(lookup.workspace);
      active.child.send(lookup.request, (error) => {
        if (error && active.lookup === lookup) {
          this.reject(lookup, error);
          this.retire(active);
          this.dispatch();
        }
      });
    }
  }

  close(): void {
    this.closed = true;
    for (const helper of this.helpers) this.retire(helper);
    for (const lookup of this.pending)
      this.reject(lookup, new Error('Filesystem lookup stopped'));
  }
}

/** Filesystem boundary for a single daemon lifetime. @internal */
export class DaemonFilesystem implements MonitorFileAccess {
  private readonly monitors = new FilesystemPool(4);
  private readonly heartbeats = new FilesystemPool(1);

  scan(monitorsDir: string, workspacePath: string) {
    return this.monitors.request(workspacePath, {
      kind: 'scan',
      path: monitorsDir,
    });
  }

  async parse(
    filePath: string,
    workspacePath: string,
  ): Promise<FilesystemResults['parse']> {
    try {
      return await this.monitors.request(workspacePath, {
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
    workspacePath: string,
  ): Promise<FilesystemResults['stat']> {
    try {
      return await this.monitors.request(workspacePath, {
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
  ): Promise<number[]> {
    try {
      return await this.heartbeats.request('', {
        kind: 'channel-bindings',
        records,
        binding,
      });
    } catch {
      return [];
    }
  }

  close(): void {
    this.monitors.close();
    this.heartbeats.close();
  }
}
