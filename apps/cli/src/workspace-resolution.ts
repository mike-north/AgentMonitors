/**
 * Which workspace a command acts on when the caller names none (005 §1).
 * Hook commands do not use this: they take the workspace from the hook payload.
 */
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workspaceMonitorsDir } from './suggested-commands.js';
import { resolvePathIdentity } from './workspace-paths.js';

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The nearest directory, from `start` upwards, holding
 * `.claude/agentmonitors.local.md` or a `.claude/monitors` directory. The walk
 * ends after the git root (a directory holding `.git`) or the filesystem root;
 * with no match the workspace is `start` itself. `~/.claude/monitors` holds
 * user-level monitors, so it does not make the home directory a project for the
 * directories below it.
 * @internal
 */
export function findWorkspaceRoot(start: string = process.cwd()): string {
  const origin = path.resolve(start);
  const home = resolvePathIdentity(os.homedir());
  let current = origin;
  for (;;) {
    if (
      existsSync(path.join(current, '.claude', 'agentmonitors.local.md')) ||
      (resolvePathIdentity(current) !== home &&
        isDirectory(workspaceMonitorsDir(current)))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (existsSync(path.join(current, '.git')) || parent === current) {
      return origin;
    }
    current = parent;
  }
}

/**
 * The definitions directory a command reads when given none. With the workspace
 * found above the current directory, it is that workspace's; otherwise (and
 * with an explicit `--workspace`) it stays relative to the current directory.
 * @internal
 */
export function defaultMonitorsDir(explicitWorkspace?: string): string {
  if (explicitWorkspace !== undefined) return '.claude/monitors';
  const root = findWorkspaceRoot();
  return root === path.resolve(process.cwd())
    ? '.claude/monitors'
    : workspaceMonitorsDir(root);
}
