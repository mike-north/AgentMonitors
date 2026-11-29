/** Derive a host-neutral, traversal-safe location for a session projection. */
import path from 'node:path';

/**
 * Shared by the built-in adapters to place a session's hook-state projection.
 *
 * @internal
 */
export function defaultHookStatePath(
  input: {
    workspacePath?: string;
    hostSessionId: string;
  },
  namespace: 'sessions' | 'codex-sessions' = 'sessions',
): string {
  const encoded = Array.from(input.hostSessionId, (char) => {
    if (/^[A-Za-z0-9_-]$/.test(char)) return char;
    const codePoint = char.codePointAt(0);
    return codePoint === undefined
      ? '_'
      : `~${codePoint.toString(16).padStart(2, '0')}`;
  }).join('');
  const sessionDir = encoded.length === 0 ? '_empty' : encoded;
  return path.join(
    input.workspacePath ?? process.cwd(),
    '.agentmonitors',
    namespace,
    sessionDir,
    'hook-state.json',
  );
}
