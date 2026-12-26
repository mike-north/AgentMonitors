/** The "monitoring is disabled here" notice shared by the authoring commands. */
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readLocalState } from './local-state.js';
import { findWorkspaceRoot } from './workspace-resolution.js';

function realPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/**
 * The project a monitors path belongs to: the directory holding its nearest
 * `.claude`/`.codex` segment, otherwise the enclosing project of the current directory. Undefined when
 * that is the home directory: user-level monitors belong to no one project.
 */
export function workspaceForMonitorsPath(
  monitorsPath: string,
): string | undefined {
  const segments = path.resolve(monitorsPath).split(path.sep);
  let workspace = findWorkspaceRoot();
  for (let index = segments.length - 1; index > 0; index -= 1) {
    if (segments[index] === '.claude' || segments[index] === '.codex') {
      workspace = path.resolve(
        segments.slice(0, index).join(path.sep) || path.sep,
      );
      break;
    }
  }
  return realPath(workspace) === realPath(os.homedir()) ? undefined : workspace;
}

/**
 * Say on stderr, so structured stdout stays parseable, that nothing will be
 * monitored until the project is enabled.
 */
export function noteIfMonitoringDisabled(
  workspacePath: string | undefined,
): void {
  if (workspacePath === undefined) return;
  if (readLocalState(workspacePath).enabled) return;
  console.error(
    `Notice: monitoring is not enabled for ${workspacePath}; run \`agentmonitors init --enable-only\` there.`,
  );
}
