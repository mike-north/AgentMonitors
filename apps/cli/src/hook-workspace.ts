/** Which workspace a hook invocation belongs to (006 §5.0). */
import path from 'node:path';
import type { HookPayload } from './hook-payload.js';

/**
 * Claude Code's payload `cwd` follows the agent into subdirectories and
 * worktrees, while `CLAUDE_PROJECT_DIR` stays at the directory the session
 * started in, so the latter wins for that host. Codex uses the payload `cwd`.
 * The result is absolute and normalized, as `session open` stores it: events
 * are projected by exact path match. Symlinks are not resolved.
 * @internal
 */
export function hookWorkspacePath(
  host: 'claude' | 'codex',
  payload: HookPayload,
): string {
  const projectDir =
    host === 'claude' ? process.env['CLAUDE_PROJECT_DIR'] : undefined;
  // An empty variable counts as unset.
  const chosen =
    projectDir !== undefined && projectDir !== ''
      ? projectDir
      : (payload.cwd ?? process.cwd());
  return path.resolve(chosen);
}
