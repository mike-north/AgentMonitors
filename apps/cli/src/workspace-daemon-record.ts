/** Local delivery evidence and workspace-scoped coordination files. */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir, writePrivateFileAtomic } from '@agentmonitors/core';
import { z } from 'zod';
import { acquireStartupLock, releaseStartupLock } from './daemon-ipc.js';
import { daemonEndpointSchema } from './daemon-replies.js';
import { resolvePathIdentity, workspacePaths } from './workspace-paths.js';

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

export type DaemonEndpoint = z.infer<typeof daemonEndpointSchema>;

function sessionRecordPath(
  workspace: string,
  session: WorkspaceSession,
): string {
  const key = createHash('sha256')
    .update(JSON.stringify([session.host, session.hostSessionId]))
    .digest('hex');
  return workspaceRecordPath(workspace, `delivery-sessions/${key}.json`);
}

const sessionRecord = z.object({
  socket: z.string(),
  cwd: z.string().exactOptional(),
  endpoint: daemonEndpointSchema.exactOptional(),
  overridden: z.boolean(),
  openedAt: z.number(),
});

const sessionEvidence = z.object({
  id: z.string().min(1),
  adapter: z.string(),
  hostSessionId: z.string(),
  workspacePath: z.string().optional(),
  endpoint: daemonEndpointSchema.exactOptional(),
});

/** Store an authoritative reply or invalidate prior evidence from an older daemon. */
export function recordWorkspaceSession(
  workspace: string,
  socket: string,
  session: WorkspaceSession,
  openedAt: number,
  overridden: boolean,
  reply: unknown,
): void {
  const { data } = sessionEvidence.safeParse(reply);
  if (
    data?.hostSessionId !== session.hostSessionId ||
    data.adapter !== (session.host === 'codex' ? 'codex' : 'claude-code')
  )
    return;
  const { endpoint } = data;
  const workspacePath = path.resolve(workspace);
  const file = sessionRecordPath(workspace, session);
  const relativeEndpoint =
    !path.isAbsolute(socket) ||
    (endpoint && endpoint.db !== ':memory:' && !path.isAbsolute(endpoint.db));
  const record = {
    socket,
    ...(relativeEndpoint ? { cwd: process.cwd() } : {}),
    ...(data.workspacePath === workspacePath && endpoint ? { endpoint } : {}),
    overridden,
    openedAt,
  };
  const unchanged = (previous: z.infer<typeof sessionRecord> | undefined) =>
    previous?.openedAt === openedAt &&
    previous.socket === socket &&
    previous.cwd === record.cwd &&
    previous.overridden === overridden &&
    previous.endpoint?.workspacePath === record.endpoint?.workspacePath &&
    previous.endpoint?.db === record.endpoint?.db &&
    previous.endpoint?.defaultDatabase === record.endpoint?.defaultDatabase &&
    previous.endpoint?.defaultSocket === record.endpoint?.defaultSocket &&
    previous.endpoint?.monitorsDir === record.endpoint?.monitorsDir;
  if (unchanged(readWorkspaceSession(workspace, session))) return;
  try {
    ensurePrivateDir(path.dirname(file));
    if (!acquireStartupLock(file)) return;
    try {
      const previous = readWorkspaceSession(workspace, session);
      if (unchanged(previous) || (previous && previous.openedAt > openedAt))
        return;
      // Once the session uses a custom or unverified route, only a new
      // registration may make it eligible again. Late replies can downgrade.
      if (
        previous?.openedAt === openedAt &&
        (previous.overridden || !previous.endpoint?.defaultDatabase) &&
        record.endpoint?.defaultDatabase &&
        !overridden
      )
        return;
      writeWorkspaceRecord(file, record);
    } finally {
      releaseStartupLock(file);
    }
  } catch {
    // Delivery remains available. Recovery requires durable evidence.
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
