/** Install the Codex workspace hook surface while preserving other hooks. */
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  lstatSync,
  constants,
  openSync,
  closeSync,
  fsyncSync,
  fchmodSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  equivalentCodexHook,
  parseCodexHooks,
  validateCodexHooks,
} from '../codex-hooks-file.js';
import { linkedCodexRoot, nearestCodexRoot } from '../codex-project-root.js';
import { assertWorkspaceCodexDirectory } from '../codex-workspace-path.js';

/** Each event is wired to the command that handles its captured input. @internal */
export const CODEX_HOOK_COMMANDS: Readonly<Record<string, string>> = {
  SessionStart: 'agentmonitors hook session-start --host codex',
  UserPromptSubmit: 'agentmonitors hook deliver --host codex',
  PreToolUse: 'agentmonitors hook deliver --host codex',
  PostToolUse: 'agentmonitors hook deliver --host codex',
  PreCompact: 'agentmonitors hook pre-compact --host codex',
  PostCompact: 'agentmonitors hook post-compact --host codex',
  SessionEnd: 'agentmonitors hook session-end --host codex',
};

/** Merge exact commands without replacing existing matcher groups or metadata. @internal */
export function installCodexHooks(
  workspace: string,
  home = process.env['CODEX_HOME'] === ''
    ? path.join(os.homedir(), '.codex')
    : (process.env['CODEX_HOME'] ?? path.join(os.homedir(), '.codex')),
  writeTemporary: (fd: number, contents: string) => void = (fd, contents) => {
    writeFileSync(fd, contents, 'utf8');
  },
): boolean {
  const resolveExisting = (value: string): string => {
    const absolute = path.resolve(value);
    try {
      return realpathSync(absolute);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(absolute);
      if (parent === absolute) return absolute;
      return path.join(resolveExisting(parent), path.basename(absolute));
    }
  };
  const homePath = resolveExisting(home);
  assertWorkspaceCodexDirectory(workspace, home);
  const workspacePath = realpathSync(workspace);
  const repo = nearestCodexRoot(workspace, ['.git']);
  if (repo && lstatSync(path.join(repo, '.git')).isFile()) {
    const main = linkedCodexRoot(repo, home);
    if (main)
      throw new Error(
        `No hooks installed here. Codex loads hooks from ${main}. First run agentmonitors init --host codex in that main checkout. Then create the worktree's .codex directory and run agentmonitors init --enable-only in this worktree. Accept the folder-trust prompt and approve the hooks in the Codex TUI for the worktree.`,
      );
  }
  const file = path.join(workspace, '.codex', 'hooks.json');
  const checkFile = (): void => {
    try {
      if (lstatSync(file).isSymbolicLink())
        throw new Error('Cannot install through a hooks.json symlink.');
      const resolved = realpathSync(file);
      const relativeFile = path.relative(workspacePath, resolved);
      if (
        relativeFile === '..' ||
        relativeFile.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeFile)
      )
        throw new Error('Cannot install hooks outside the workspace.');
      const homeRelative = path.relative(homePath, resolved);
      if (
        homeRelative === '' ||
        (homeRelative !== '..' &&
          !homeRelative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(homeRelative))
      )
        throw new Error('Cannot install hooks in the Codex home.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  };
  checkFile();
  let raw: string | undefined;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const checked: unknown = raw === undefined ? {} : parseCodexHooks(raw);
  validateCodexHooks(checked);
  // Preserve the source token of every number, including integers beyond JS precision.
  const parse = JSON.parse as (
    text: string,
    reviver: (
      key: string,
      value: unknown,
      context: { source?: string },
    ) => unknown,
  ) => unknown;
  const rawNumber = (
    JSON as typeof JSON & { rawJSON: (source: string) => unknown }
  ).rawJSON;
  const config: unknown =
    raw === undefined
      ? {}
      : parse(raw, (_key, value, context) =>
          typeof value === 'number' && context.source !== undefined
            ? rawNumber(context.source)
            : value,
        );
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw new Error('Invalid Codex hooks configuration');
  const root = config as Record<string, unknown>;
  const hooks = root['hooks'] === undefined ? {} : root['hooks'];
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks))
    throw new Error('Invalid Codex hooks configuration');
  const events = hooks as Record<string, unknown>;
  const checkedEvents = ((checked as Record<string, unknown>)['hooks'] ??
    {}) as Record<string, unknown>;
  let changed = raw === undefined || root['hooks'] === undefined;
  for (const [event, command] of Object.entries(CODEX_HOOK_COMMANDS)) {
    const groups = events[event] === undefined ? [] : events[event];
    if (!Array.isArray(groups))
      throw new Error(`Invalid Codex hook groups for ${event}`);
    const checkedGroups = checkedEvents[event] ?? [];
    const installed =
      Array.isArray(checkedGroups) &&
      checkedGroups.some((group: unknown) => {
        if (!group || typeof group !== 'object') return false;
        const handlers = (group as Record<string, unknown>)['hooks'];
        return (
          Array.isArray(handlers) &&
          handlers.some(
            (handler: unknown) =>
              !!handler &&
              typeof handler === 'object' &&
              equivalentCodexHook(
                event,
                command,
                group as Record<string, unknown>,
                handler as Record<string, unknown>,
              ),
          )
        );
      });
    if (!installed) {
      groups.push({ hooks: [{ type: 'command', command }] });
      events[event] = groups;
      changed = true;
    }
  }
  if (changed) {
    root['hooks'] = events;
    mkdirSync(path.dirname(file), { recursive: true });
    checkFile();
    const mode = raw === undefined ? undefined : lstatSync(file).mode & 0o7777;
    const temporary = path.join(
      path.dirname(file),
      `.hooks-${randomUUID()}.tmp`,
    );
    let fd: number | undefined;
    let created = false;
    try {
      fd = openSync(
        temporary,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        mode ?? 0o666,
      );
      created = true;
      if (mode !== undefined) fchmodSync(fd, mode);
      writeTemporary(fd, `${JSON.stringify(root, null, 2)}\n`);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      checkFile();
      renameSync(temporary, file);
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (created) rmSync(temporary, { force: true });
    }
  }
  return changed;
}
