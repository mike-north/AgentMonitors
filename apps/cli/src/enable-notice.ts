/** The "monitoring is disabled here" notice shared by the authoring commands. */
import path from 'node:path';
import { readLocalState } from './local-state.js';

/**
 * The project a monitors path belongs to: the directory holding its nearest
 * `.claude`/`.codex` segment, otherwise the current directory.
 */
export function workspaceForMonitorsPath(monitorsPath: string): string {
  const segments = path.resolve(monitorsPath).split(path.sep);
  for (let index = segments.length - 1; index > 0; index -= 1) {
    if (segments[index] === '.claude' || segments[index] === '.codex') {
      return path.resolve(segments.slice(0, index).join(path.sep) || path.sep);
    }
  }
  return process.cwd();
}

/**
 * Say on stderr, so structured stdout stays parseable, that nothing will be
 * monitored until the project is enabled.
 */
export function noteIfMonitoringDisabled(workspacePath: string): void {
  if (readLocalState(workspacePath).enabled) return;
  console.error(
    `Notice: monitoring is not enabled for ${workspacePath}; run \`agentmonitors init --enable-only\` there.`,
  );
}
