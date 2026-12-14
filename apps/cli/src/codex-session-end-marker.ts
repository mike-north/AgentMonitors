/** Persist the most recent Codex session end beside that host's projection. */
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { codexAdapter, claudeCodeAdapter } from '@agentmonitors/core';
import type { DeliveryHost } from './workspace-daemon-record.js';

/** Keep identity encoding identical to the Codex hook-state namespace. */
function markerPath(
  workspacePath: string,
  hostSessionId: string,
  host: DeliveryHost,
): string {
  return path.join(
    path.dirname(
      (host === 'codex'
        ? codexAdapter
        : claudeCodeAdapter
      ).defaultHookStatePath({ workspacePath, hostSessionId }),
    ),
    'session-end.json',
  );
}

/** Atomically record the end time; marker failures do not interrupt a hook. */
export function writeCodexSessionEndMarker(
  workspacePath: string,
  hostSessionId: string,
  endedAt: number,
  host: DeliveryHost = 'codex',
): void {
  let temporary: string | undefined;
  try {
    const target = markerPath(workspacePath, hostSessionId, host);
    temporary = `${target}.${randomUUID()}.tmp`;
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const previous = readCodexSessionEndMarker(
      workspacePath,
      hostSessionId,
      host,
    );
    writeFileSync(
      temporary,
      JSON.stringify({ endedAt: Math.max(previous ?? endedAt, endedAt) }),
      {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      },
    );
    renameSync(temporary, target);
  } catch {
    // A missing marker preserves the existing best-effort session behavior.
  } finally {
    if (temporary)
      try {
        rmSync(temporary, { force: true });
      } catch {
        /* Cleanup is best effort. */
      }
  }
}

/** Read a valid end time or fall back to the ordinary session behavior. */
export function readCodexSessionEndMarker(
  workspacePath: string,
  hostSessionId: string,
  host: DeliveryHost = 'codex',
): number | undefined {
  try {
    const value: unknown = JSON.parse(
      readFileSync(markerPath(workspacePath, hostSessionId, host), 'utf8'),
    );
    if (typeof value !== 'object' || value === null || !('endedAt' in value))
      return undefined;
    const endedAt = value.endedAt;
    return typeof endedAt === 'number' && Number.isFinite(endedAt)
      ? endedAt
      : undefined;
  } catch {
    return undefined;
  }
}
