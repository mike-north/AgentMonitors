/** Admission and retry policy shared by session registration and delivery recovery. */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensurePrivateDir } from '@agentmonitors/core';
import { z } from 'zod';
import { hookDeadlineSignal } from './codex-hook-deadline.js';
import { readCodexSessionEndMarker } from './codex-session-end-marker.js';
import {
  acquireStartupLock,
  daemonAvailable,
  daemonProcessAlive,
  ensureSocketDir,
  releaseStartupLock,
  resolveSocketPath,
} from './daemon-ipc.js';
import { spawnDetachedDaemon } from './detached-spawn.js';
import { MAX_TIMER_DELAY_MS, parseIntegerOption } from './integer-option.js';
import { readLocalState, type LocalState } from './local-state.js';
import { resolvePathIdentity, workspacePaths } from './workspace-paths.js';
import {
  databaseIdentity,
  readSocketDaemon,
  readWorkspaceDaemon,
  readWorkspaceRecord,
  readWorkspaceSession,
  socketIdentity,
  workspaceRecordPath,
  writeWorkspaceRecord,
  type WorkspaceDaemonBinding,
  type WorkspaceSession,
} from './workspace-daemon-record.js';

/** Readiness budget for call sites that can wait. @internal */
export const WORKSPACE_BOOT_TIMEOUT_MS = 8_000;
const BOOT_RETRY_MS = 30_000;

/** Whether the endpoint is ready, pending, unavailable, or ineligible. @internal */
export type WorkspaceBootResult =
  | 'ready'
  | 'starting'
  | 'unavailable'
  | 'ineligible';

/** Host session authorizing the workspace boot. @internal */
export interface WorkspaceBootRequest extends WorkspaceSession {
  /** SessionStart may create a daemon and establish a new session generation. */
  startedAt?: number;
}

/** Resolve the configured workspace endpoint and database. @internal */
export function workspaceDaemonBinding(
  workspacePath: string,
  state: LocalState,
): WorkspaceDaemonBinding {
  const work = path.resolve(workspacePath);
  const paths = workspacePaths(work);
  return {
    workspacePath: work,
    socket: socketIdentity(resolveSocketPath(state.socket ?? paths.socket)),
    db: state.db ?? paths.db,
  };
}

/** Check the latest host lifecycle generation. @internal */
export function workspaceSessionEnded(
  workspace: string,
  request: WorkspaceBootRequest,
): boolean {
  const ended = readCodexSessionEndMarker(
    workspace,
    request.hostSessionId,
    request.host,
  );
  if (ended === undefined) return false;
  const openedAt =
    request.startedAt ?? readWorkspaceSession(workspace, request)?.openedAt;
  return openedAt === undefined || ended >= openedAt;
}

function managedDb(workspace: string, db: string): boolean {
  const absolute = resolvePathIdentity(db);
  return [workspace, workspacePaths(workspace).dir].some((name) => {
    const dir = resolvePathIdentity(name);
    const relative = path.relative(dir, absolute);
    return (
      relative !== '' &&
      !relative.startsWith('..' + path.sep) &&
      relative !== '..' &&
      !path.isAbsolute(relative)
    );
  });
}

/** Revalidate under both the caller's spawn lock and the daemon's lifetime lock. @internal */
export function authorizedWorkspaceBoot(
  workspace: string,
  socket: string,
  request: WorkspaceBootRequest,
  state = readLocalState(workspace),
): WorkspaceDaemonBinding | undefined {
  if (!state.enabled || workspaceSessionEnded(workspace, request))
    return undefined;
  const binding = workspaceDaemonBinding(workspace, state);
  if (socketIdentity(socket) !== binding.socket) return undefined;
  const previous = readSocketDaemon(socket);
  if (previous && previous.workspacePath !== resolvePathIdentity(workspace))
    return undefined;
  if (request.startedAt === undefined) {
    const session = readWorkspaceSession(workspace, request);
    if (
      session?.socket !== binding.socket ||
      session.database !== previous?.identity
    )
      return undefined;
  }
  if (previous?.socket === binding.socket) {
    const configured =
      state.db === undefined ? undefined : resolvePathIdentity(state.db);
    if (configured === previous.configuredDb || configured === previous.db)
      return databaseIdentity(previous.db) === previous.identity
        ? { ...binding, db: previous.db }
        : undefined;
  }
  // Only SessionStart can establish an initial binding. An unclaimed custom
  // socket can be paired with an explicitly configured workspace database.
  if (
    request.startedAt !== undefined &&
    (state.socket === undefined ||
      binding.socket ===
        socketIdentity(
          resolveSocketPath(workspacePaths(binding.workspacePath).socket),
        ) ||
      managedDb(binding.workspacePath, binding.socket) ||
      (state.db !== undefined && path.isAbsolute(state.db))) &&
    managedDb(binding.workspacePath, binding.db)
  )
    return binding;
  return undefined;
}

const attemptSchema = z.object({
  id: z.string(),
  socket: z.string(),
  pid: z.number().int().positive().optional(),
  startedAt: z.number(),
  failedAt: z.number().optional(),
});

/** Validate the request handed to the detached child. @internal */
export const detachedWorkspaceBootSchema = z.object({
  request: z.object({
    host: z.enum(['claude', 'codex']),
    hostSessionId: z.string().min(1),
    startedAt: z.number().exactOptional(),
  }) satisfies z.ZodType<WorkspaceBootRequest>,
  attemptId: z.uuid(),
});

/** Identifies the detached boot whose result the callers are waiting for. @internal */
export type DetachedWorkspaceBoot = z.infer<typeof detachedWorkspaceBootSchema>;

function withBootLock<T>(workspace: string, action: () => T): T | undefined {
  const lock = workspaceRecordPath(workspace, 'daemon-boot');
  ensurePrivateDir(path.dirname(lock));
  if (!acquireStartupLock(lock)) return undefined;
  try {
    return action();
  } finally {
    releaseStartupLock(lock);
  }
}

/** A detached child can record failure even after the requesting hook exits. @internal */
export function recordWorkspaceBootFailure(
  workspace: string,
  id: string,
): void {
  try {
    withBootLock(workspace, () => {
      const file = workspaceRecordPath(workspace, 'daemon-boot.json');
      const record = readWorkspaceRecord(file, attemptSchema);
      if (record?.id === id && record.failedAt === undefined)
        writeWorkspaceRecord(file, { ...record, failedAt: Date.now() });
    });
  } catch {
    // Waiting callers can also detect the exited child from its PID.
  }
}

/** Share a starting or failed attempt between one-shot hooks and channel polls. @internal */
export async function bootWorkspaceDaemon(
  workspacePath: string,
  socket: string,
  request: WorkspaceBootRequest,
  diagnostic: (message: string) => void,
  shouldContinue: () => boolean = () => true,
): Promise<WorkspaceBootResult> {
  const live = () => shouldContinue() && !hookDeadlineSignal()?.aborted;
  const attemptFile = workspaceRecordPath(workspacePath, 'daemon-boot.json');
  const endpoint = socketIdentity(socket);
  const current = () => {
    const attempt = readWorkspaceRecord(attemptFile, attemptSchema);
    return attempt?.socket === endpoint ? attempt : undefined;
  };
  try {
    if (!live()) return 'ineligible';
    // Do not probe or start an endpoint on behalf of an explicitly ended session.
    if (workspaceSessionEnded(workspacePath, request)) return 'ineligible';
    if (await daemonAvailable(socket)) return 'ready';
    if (!live()) return 'ineligible';
    const result = withBootLock(workspacePath, (): WorkspaceBootResult => {
      const state = readLocalState(workspacePath);
      if (
        !live() ||
        !state.enabled ||
        workspaceSessionEnded(workspacePath, request)
      )
        return 'ineligible';
      const binding = authorizedWorkspaceBoot(
        workspacePath,
        socket,
        request,
        state,
      );
      if (!binding) return 'unavailable';
      const old = current();
      const previous = readWorkspaceDaemon(workspacePath, socket);
      if (
        old?.pid &&
        old.pid !== previous?.pid &&
        old.failedAt === undefined &&
        daemonProcessAlive(old.pid)
      )
        return Date.now() - old.startedAt < WORKSPACE_BOOT_TIMEOUT_MS
          ? 'starting'
          : 'unavailable';
      if (
        old &&
        (old.pid === undefined || old.pid !== previous?.pid) &&
        Date.now() - (old.failedAt ?? old.startedAt) < BOOT_RETRY_MS
      )
        return 'unavailable';
      // A draining daemon or a manually started contender may already hold
      // admission. The detached child acquires it independently before I/O.
      ensureSocketDir(binding.socket);
      if (!acquireStartupLock(binding.socket)) return 'starting';
      releaseStartupLock(binding.socket);
      const reap = state.reapAfterMs;
      const validReap =
        reap !== undefined &&
        parseIntegerOption('--reap-after-ms', String(reap), {
          min: 0,
          max: MAX_TIMER_DELAY_MS,
        }).ok;
      if (reap !== undefined && !validReap)
        diagnostic(
          `AgentMon: ignoring persisted reap-after-ms ${String(reap)}; daemon will use its default.`,
        );
      const startedAt = Date.now();
      const id = randomUUID();
      const attempt = { id, socket: binding.socket, startedAt };
      writeWorkspaceRecord(attemptFile, attempt);
      const started = spawnDetachedDaemon({
        ...binding,
        monitorsDir: path.join(binding.workspacePath, '.claude', 'monitors'),
        pollMs: 1_000,
        ...(validReap ? { reapAfterMs: reap } : {}),
        workspaceBoot: { request, attemptId: id },
        onSpawnError: (error) => {
          diagnostic(`Failed to spawn daemon: ${error.message}`);
        },
      });
      writeWorkspaceRecord(attemptFile, { ...attempt, pid: started.pid });
      const failed = () => {
        recordWorkspaceBootFailure(workspacePath, id);
      };
      started.child.once('exit', failed);
      started.child.once('error', failed);
      return 'starting';
    });
    if (result && result !== 'starting') return result;
    // Codex's foreground deadline cannot accommodate a detached bootstrap.
    if (hookDeadlineSignal()) return 'starting';
    const deadline = Date.now() + WORKSPACE_BOOT_TIMEOUT_MS;
    do {
      if (!live()) return 'ineligible';
      if (await daemonAvailable(socket)) return 'ready';
      const attempt = current();
      if (
        attempt &&
        (attempt.pid === undefined ||
          attempt.pid !== readWorkspaceDaemon(workspacePath, socket)?.pid) &&
        (attempt.failedAt !== undefined ||
          (attempt.pid !== undefined && !daemonProcessAlive(attempt.pid)))
      )
        return 'unavailable';
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    return 'unavailable';
  } catch (error) {
    diagnostic(
      `AgentMon: could not start the workspace daemon: ${String(error)}`,
    );
    return 'unavailable';
  }
}
