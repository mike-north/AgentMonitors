/** Durable startup facts recorded by the daemon that opened the workspace database. */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { writePrivateFileAtomic } from '@agentmonitors/core';
import { z } from 'zod';
import {
  resolveDataRoot,
  resolvePathIdentity,
  workspacePaths,
} from './workspace-paths.js';

export interface WorkspaceDaemonBinding {
  workspacePath: string;
  socket: string;
  db: string;
}

export type DeliveryHost = 'claude' | 'codex';
export interface WorkspaceSession {
  host: DeliveryHost;
  hostSessionId: string;
}

const daemonRecord = z.object({
  workspacePath: z.string(),
  socket: z.string(),
  db: z.string(),
  configuredDb: z.string().optional(),
  identity: z.string(),
  pid: z.number().int().positive(),
});

export function readWorkspaceRecord<T>(
  file: string,
  schema: z.ZodType<T>,
): T | undefined {
  try {
    return schema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

export function writeWorkspaceRecord(file: string, record: object): void {
  writePrivateFileAtomic(file, JSON.stringify(record), {
    tempSuffix: `.${randomUUID()}`,
  });
}

export function workspaceRecordPath(workspace: string, file: string): string {
  return path.join(workspacePaths(resolvePathIdentity(workspace)).dir, file);
}

export function socketIdentity(socket: string): string {
  // Resolve the parent while preserving the name of the actual listening inode.
  const parent = path.dirname(socket);
  let canonical: string;
  try {
    canonical = realpathSync.native(parent);
  } catch {
    canonical = resolvePathIdentity(parent);
  }
  return path.join(canonical, path.basename(socket));
}

export function databaseIdentity(db: string): string | undefined {
  try {
    if (db === ':memory:') return undefined;
    const stat = statSync(db, { bigint: true });
    return stat.isFile()
      ? `${String(stat.dev)}:${String(stat.ino)}`
      : undefined;
  } catch {
    return undefined;
  }
}

function daemonRecordPath(socket: string): string {
  const key = createHash('sha256').update(socketIdentity(socket)).digest('hex');
  return path.join(
    resolveDataRoot(),
    'agentmonitors',
    'daemon-bindings',
    `${key}.json`,
  );
}

export function recordWorkspaceDaemon(
  binding: WorkspaceDaemonBinding,
  configuredDb?: string,
): void {
  const identity = databaseIdentity(binding.db);
  const file = daemonRecordPath(binding.socket);
  if (!identity) {
    // An in-memory daemon supersedes any previous file-backed daemon.
    rmSync(file, { force: true });
    return;
  }
  writeWorkspaceRecord(file, {
    workspacePath: resolvePathIdentity(binding.workspacePath),
    socket: socketIdentity(binding.socket),
    db: realpathSync(binding.db),
    identity,
    configuredDb,
    pid: process.pid,
  });
}

/** Read the owner that last published this endpoint. @internal */
export function readSocketDaemon(socket: string) {
  return readWorkspaceRecord(daemonRecordPath(socket), daemonRecord);
}

/** Read serving evidence belonging to this workspace. @internal */
export function readWorkspaceDaemon(workspace: string, socket: string) {
  const record = readSocketDaemon(socket);
  return record?.workspacePath === resolvePathIdentity(workspace)
    ? record
    : undefined;
}

function sessionRecordPath(
  workspace: string,
  session: WorkspaceSession,
): string {
  const key = createHash('sha256')
    .update(JSON.stringify([session.host, session.hostSessionId]))
    .digest('hex');
  return workspaceRecordPath(workspace, `sessions/${key}.json`);
}

const sessionRecord = z.object({
  socket: z.string(),
  database: z.string(),
  openedAt: z.number(),
});

export function recordWorkspaceSession(
  workspace: string,
  socket: string,
  session: WorkspaceSession,
  openedAt: number,
): void {
  const binding = readWorkspaceDaemon(workspace, socket);
  const endpoint = socketIdentity(socket);
  if (binding?.socket !== endpoint) return;
  try {
    writeWorkspaceRecord(sessionRecordPath(workspace, session), {
      socket: endpoint,
      database: binding.identity,
      openedAt,
    });
  } catch {
    // Existing delivery can proceed. Automatic recovery requires this evidence.
  }
}

export function readWorkspaceSession(
  workspace: string,
  session: WorkspaceSession,
) {
  return readWorkspaceRecord(
    sessionRecordPath(workspace, session),
    sessionRecord,
  );
}
