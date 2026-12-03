/** Keep project configuration within its checkout and outside the Codex home. */
import { realpathSync } from 'node:fs';
import path from 'node:path';

/** Resolve existing ancestors even when the final project directory is not yet present. */
function resolveExisting(value: string): string {
  const absolute = path.resolve(value);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(absolute);
    return parent === absolute
      ? absolute
      : path.join(resolveExisting(parent), path.basename(absolute));
  }
}

/** Check the project directory without opening any file in the Codex home. @internal */
export function assertWorkspaceCodexDirectory(
  workspace: string,
  home: string,
): void {
  const target = resolveExisting(path.join(workspace, '.codex'));
  const root = realpathSync(workspace);
  const homePath = resolveExisting(home);
  const inHome = path.relative(homePath, target);
  if (
    inHome === '' ||
    (inHome !== '..' &&
      !inHome.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(inHome))
  )
    throw new Error('Cannot use workspace hooks in the Codex home.');
  const inWorkspace = path.relative(root, target);
  if (
    inWorkspace === '..' ||
    inWorkspace.startsWith(`..${path.sep}`) ||
    path.isAbsolute(inWorkspace)
  )
    throw new Error('Cannot use hooks outside the workspace.');
}
