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
 * Whether an ancestor's markers may choose the workspace: the directory, its
 * `.claude` and the marker all belong to this user and no one else can write
 * the two directories. Another user of the machine can otherwise plant a
 * marker (in `/tmp`, say) that names their own socket and store.
 */
function isOwnMarker(directory: string, marker: string): boolean {
  const uid = process.getuid?.();
  const claude = path.join(directory, '.claude');
  return [directory, claude, marker].every((target) => {
    try {
      const stats = statSync(target);
      return (
        stats.uid === uid && (target === marker || (stats.mode & 0o002) === 0)
      );
    } catch {
      return false;
    }
  });
}

/**
 * The nearest directory, from `start` upwards, holding
 * `.claude/agentmonitors.local.md` or a `.claude/monitors` directory. The walk
 * ends after the git root (a directory holding `.git`), the home directory or
 * the filesystem root, so it never climbs above home from below it. An
 * ancestor of `start` counts only when this user owns its markers; with no match the workspace is `start` itself. `~/.claude/monitors` holds
 * user-level monitors, so it does not make the home directory a project for the
 * directories below it.
 * @internal
 */
export function findWorkspaceRoot(start: string = process.cwd()): string {
  const origin = path.resolve(start);
  const home = resolvePathIdentity(os.homedir());
  let current = origin;
  for (;;) {
    const atHome = resolvePathIdentity(current) === home;
    const local = path.join(current, '.claude', 'agentmonitors.local.md');
    const monitors = workspaceMonitorsDir(current);
    const marker = existsSync(local)
      ? local
      : !atHome && isDirectory(monitors)
        ? monitors
        : undefined;
    if (
      marker !== undefined &&
      (current === origin || isOwnMarker(current, marker))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (
      atHome ||
      existsSync(path.join(current, '.git')) ||
      parent === current
    ) {
      return origin;
    }
    current = parent;
  }
}

/**
 * The definitions directory a command reads when given none: that of the
 * workspace it acts on, whether named or found. Kept relative when that
 * workspace is the current directory.
 * @internal
 */
export function defaultMonitorsDir(explicitWorkspace?: string): string {
  const root = path.resolve(explicitWorkspace ?? findWorkspaceRoot());
  return root === path.resolve(process.cwd())
    ? '.claude/monitors'
    : workspaceMonitorsDir(root);
}

/**
 * The workspace and definitions directory `daemon once` and `daemon run` act
 * on. A definitions path is relative to the current directory, so from a
 * subdirectory it can name nothing while the workspace resolves to the
 * enclosing project. Observing that would take over the project's daemon and
 * watch nothing, so it throws instead.
 * @internal
 */
export function resolveObservationTarget(
  monitorsDirArg: string | undefined,
  explicitWorkspace: string | undefined,
): { workspace: string; monitorsDir: string } {
  const workspace = path.resolve(explicitWorkspace ?? findWorkspaceRoot());
  if (
    monitorsDirArg !== undefined &&
    explicitWorkspace === undefined &&
    workspace !== path.resolve(process.cwd()) &&
    !isDirectory(path.resolve(monitorsDirArg))
  ) {
    throw new Error(
      `No monitors directory at ${path.resolve(monitorsDirArg)}. The workspace here is ${workspace}: omit the directory to use its own monitors, or give one that exists.`,
    );
  }
  return {
    workspace,
    monitorsDir: monitorsDirArg ?? defaultMonitorsDir(explicitWorkspace),
  };
}
