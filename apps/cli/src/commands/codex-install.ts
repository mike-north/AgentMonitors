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
import {
  buildCodexHookCommand,
  assertCodexCliPaths,
  CODEX_HOOK_ACTIONS,
  isOwnedCodexHook,
  readCodexCliPackage,
  runningCodexCli,
} from '../codex-hook-command.js';

/** Each event is wired to the command that handles its captured input. @internal */
export const CODEX_HOOK_COMMANDS: Readonly<Record<string, string>> =
  Object.fromEntries(
    Object.entries(CODEX_HOOK_ACTIONS).map(([event, action]) => [
      event,
      `agentmonitors hook ${action} --host codex`,
    ]),
  );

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
  // Resolve before any workspace mutation so a temporary install fails closed.
  const cli = runningCodexCli();
  assertCodexCliPaths(cli.node, cli.entry, home);
  if (!readCodexCliPackage(cli.entry, home))
    throw new Error(
      'Cannot identify the @agentmonitors/cli package for Codex hooks. Install it persistently, then run agentmonitors init --host codex.',
    );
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
  for (const [event, action] of Object.entries(CODEX_HOOK_ACTIONS)) {
    const command = buildCodexHookCommand(cli.node, cli.entry, action);
    const groups = events[event] === undefined ? [] : events[event];
    if (!Array.isArray(groups))
      throw new Error(`Invalid Codex hook groups for ${event}`);
    const checkedGroups = checkedEvents[event] ?? [];
    // Replace an equivalent AgentMon handler in its original position. Its
    // group and handler metadata remain intact, including any user hooks.
    let retained = false;
    if (Array.isArray(checkedGroups)) {
      checkedGroups.forEach((group: unknown, groupIndex: number) => {
        if (!group || typeof group !== 'object') return;
        const record = group as Record<string, unknown>;
        if (!Array.isArray(record['hooks'])) return;
        const handlers = record['hooks'] as unknown[];
        for (
          let handlerIndex = 0;
          handlerIndex < handlers.length;
          handlerIndex++
        ) {
          const handler = handlers[handlerIndex];
          if (!handler || typeof handler !== 'object') continue;
          const entry = handler as Record<string, unknown>;
          const old = entry['command'];
          if (typeof old !== 'string') continue;
          if (!isOwnedCodexHook(old, event)) continue;
          if (!equivalentCodexHook(event, old, record, entry)) continue;
          if (retained) {
            const shiftsUser = handlers
              .slice(handlerIndex + 1)
              .some((later) => {
                if (!later || typeof later !== 'object') return true;
                const item = later as Record<string, unknown>;
                const laterCommand = item['command'];
                return (
                  typeof laterCommand !== 'string' ||
                  !isOwnedCodexHook(laterCommand, event) ||
                  !equivalentCodexHook(event, laterCommand, record, item)
                );
              });
            if (shiftsUser)
              throw new Error(
                `Cannot migrate ${file}: ${event} group ${String(groupIndex)} has a duplicate AgentMon hook before another handler. Remove the duplicate manually, then reapprove any affected hooks in Codex.`,
              );
            const targetGroup = groups[groupIndex] as Record<string, unknown>;
            (targetGroup['hooks'] as unknown[]).splice(handlerIndex, 1);
            handlers.splice(handlerIndex, 1);
            changed = true;
            handlerIndex--;
            continue;
          }
          retained = true;
          if (old !== command) {
            const targetGroup = groups[groupIndex] as Record<string, unknown>;
            const targetHandler = (
              targetGroup['hooks'] as Record<string, unknown>[]
            )[handlerIndex];
            if (!targetHandler) throw new Error('Invalid Codex hook handler');
            targetHandler['command'] = command;
            entry['command'] = command;
            changed = true;
          }
        }
      });
    }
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
