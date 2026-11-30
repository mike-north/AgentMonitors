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
import { codexAdapter } from '@agentmonitors/core';

/** Keep identity encoding identical to the Codex hook-state namespace. */
function markerPath(workspacePath: string, hostSessionId: string): string {
  return path.join(
    path.dirname(
      codexAdapter.defaultHookStatePath({ workspacePath, hostSessionId }),
    ),
    'session-end.json',
  );
}

/** Atomically record the end time; marker failures do not interrupt a hook. */
export function writeCodexSessionEndMarker(
  workspacePath: string,
  hostSessionId: string,
  endedAt: number,
): void {
  let temporary: string | undefined;
  try {
    const target = markerPath(workspacePath, hostSessionId);
    temporary = `${target}.${randomUUID()}.tmp`;
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const previous = readCodexSessionEndMarker(workspacePath, hostSessionId);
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
): number | undefined {
  try {
    const value: unknown = JSON.parse(
      readFileSync(markerPath(workspacePath, hostSessionId), 'utf8'),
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
