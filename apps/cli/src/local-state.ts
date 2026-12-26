/** Workspace coordination shared by daemon startup, hooks and offline CLI readers. */
import { randomUUID } from 'node:crypto';
import {
  chownSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  PRIVATE_FILE_MODE,
  restrictExistingPathMode,
} from '@agentmonitors/core';
import { resolveSocketPath } from './daemon-ipc.js';
import { workspaceHash, workspacePaths } from './workspace-paths.js';

export interface LocalState {
  enabled: boolean;
  socket?: string;
  db?: string;
  /**
   * The workspace a derived `socket` or `db` was derived for, recorded only when
   * one of them is derived. A copy of the file in another directory reads
   * without the paths derived for that workspace.
   */
  workspace?: string;
  reapAfterMs?: number;
  /** Complete unapplied claim-ttl-ms field line, including whitespace; only runtime construction interprets it. */
  claimTtlMs?: string;
  /**
   * ISO timestamp of the most recent time THIS workspace's own lazy-boot
   * (`session start`'s check-then-spawn) gave up waiting for the daemon to
   * answer, persisted WITHOUT `socket` (issue #389 review finding 6). Distinguishes
   * "enabled, no socket, because the automated boot just failed" from "enabled,
   * no socket, because no session has ever started here" — both look identical
   * on `enabled`/`socket` alone, but `hook deliver`'s always-on no-socket
   * warning owes a different remediation to each (see
   * `hook-deliver-warnings.ts` `describeBootFailedNoSocketWarning`). Cleared
   * (omitted) the next time `session start` succeeds.
   */
  lastBootFailureAt?: string;
}

const DEFAULT_REAP_AFTER_MS = 5 * 60 * 1000;

function filePath(workspacePath: string): string {
  return path.join(workspacePath, '.claude', 'agentmonitors.local.md');
}

/**
 * Parse a minimal YAML frontmatter block (scalar values only: boolean, number,
 * string). Returns the parsed key/value pairs or null if the content doesn't
 * start with a valid `---\n...\n---` block.
 *
 * We intentionally avoid depending on gray-matter in the CLI package; the
 * `.local.md` format only ever contains simple scalars written by writeLocalState.
 */
function parseFrontmatter(raw: string): Record<string, unknown> | null {
  const lines = raw.split('\n');
  if (lines[0]?.trimEnd() !== '---') return null;
  const closeIdx = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  if (closeIdx === -1) return null;
  const data: Record<string, unknown> = {};
  for (let i = 1; i < closeIdx; i++) {
    const line = lines[i] ?? '';
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    // Preserve the entire policy field for coordination, including separator
    // and trailing bytes. Only runtime composition interprets its value.
    if (key === 'claim-ttl-ms') {
      data[key] = line;
      continue;
    }
    const rawVal = line.slice(colonIdx + 1).trim();
    if (rawVal === 'true') {
      data[key] = true;
    } else if (rawVal === 'false') {
      data[key] = false;
    } else if (rawVal !== '' && !isNaN(Number(rawVal))) {
      data[key] = Number(rawVal);
    } else {
      data[key] = rawVal;
    }
  }
  return data;
}

/** Whether two spellings name one directory, symlinked spellings included. */
function isSameDirectory(recorded: string, workspacePath: string): boolean {
  if (path.resolve(recorded) === path.resolve(workspacePath)) return true;
  try {
    const a = statSync(recorded);
    const b = statSync(workspacePath);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

/** Whether `file` is this workspace's `name`, whatever data root it is under. */
function isWorkspaceData(
  workspacePath: string,
  file: string,
  name: string,
): boolean {
  return path
    .resolve(file)
    .endsWith(
      path.join(
        path.sep,
        'agentmonitors',
        'workspaces',
        workspaceHash(workspacePath),
        name,
      ),
    );
}

/** Whether `db` is the default derived from this workspace's path. */
function isDerivedDb(workspacePath: string, db: string): boolean {
  return isWorkspaceData(workspacePath, db, 'inbox.db');
}

/**
 * Whether `socket` is the default derived from this workspace's path, either as
 * spelled or as the shorter path that replaces one over the socket limit.
 */
function isDerivedSocket(workspacePath: string, socket: string): boolean {
  return (
    isWorkspaceData(workspacePath, socket, 'agentmonitors.sock') ||
    socket === resolveSocketPath(workspacePaths(workspacePath).socket)
  );
}

/** Read coordination only. Absent/unparseable → disabled; claim policy remains unapplied raw text. */
export function readLocalState(workspacePath: string): LocalState {
  let raw: string;
  try {
    raw = readFileSync(filePath(workspacePath), 'utf-8');
  } catch {
    return { enabled: false };
  }
  let data: Record<string, unknown> | null;
  try {
    data = parseFrontmatter(raw);
  } catch {
    return { enabled: false };
  }
  if (data === null) return { enabled: false };
  const reap = data['reap-after-ms'];
  const recorded = data['workspace'];
  const owner = typeof recorded === 'string' ? recorded : undefined;
  // A record for another directory came with a copy of this file. Each path
  // derived for that directory is dropped; a hand-written one stays.
  const copiedFrom =
    owner !== undefined && !isSameDirectory(owner, workspacePath)
      ? owner
      : undefined;
  const saved = (
    key: 'socket' | 'db',
    isDerived: (workspace: string, value: string) => boolean,
  ): string | undefined => {
    const value = data[key];
    if (typeof value !== 'string') return undefined;
    return copiedFrom !== undefined && isDerived(copiedFrom, value)
      ? undefined
      : value;
  };
  const socket = saved('socket', isDerivedSocket);
  const db = saved('db', isDerivedDb);
  const endpoint = {
    ...(socket !== undefined ? { socket } : {}),
    ...(db !== undefined ? { db } : {}),
    ...(owner !== undefined && copiedFrom === undefined
      ? { workspace: owner }
      : {}),
  };
  return {
    enabled: data['enabled'] === true,
    ...(typeof data['claim-ttl-ms'] === 'string'
      ? { claimTtlMs: data['claim-ttl-ms'] }
      : {}),
    ...endpoint,
    reapAfterMs: typeof reap === 'number' ? reap : DEFAULT_REAP_AFTER_MS,
    ...(typeof data['last-boot-failure-at'] === 'string'
      ? { lastBootFailureAt: data['last-boot-failure-at'] }
      : {}),
  };
}

/**
 * The file a write must replace: the end of the symlink chain, so a symlinked
 * state file stays a symlink.
 */
function writeTarget(file: string): string {
  let current = file;
  // The bound matches the kernel's usual symlink-loop limit.
  for (let hop = 0; hop < 40; hop++) {
    try {
      if (!lstatSync(current).isSymbolicLink()) return current;
      const link = readlinkSync(current);
      // A relative link starts at the directory that really holds it, which a
      // symlinked `.claude/` makes differ from the spelled one. It is joined
      // unnormalized so `..` is followed as the kernel follows it.
      current = path.isAbsolute(link)
        ? link
        : `${realpathSync.native(path.dirname(current))}/${link}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return current;
      throw error;
    }
  }
  throw new Error(`Too many symbolic links: ${file}`);
}

/** Rename failures after which writing the existing file can still work. */
const IN_PLACE_ERROR_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'EBUSY']);

/** Rewrite `target` itself. Not atomic, but keeps its owner and group. */
function writeInPlace(target: string, content: string): void {
  writeFileSync(target, content, {
    encoding: 'utf-8',
    mode: PRIVATE_FILE_MODE,
  });
  restrictExistingPathMode(target, PRIVATE_FILE_MODE);
}

/** Give `file` the owner of `target`; false when that is not permitted. */
function takeOwner(file: string, target: string): boolean {
  const wanted = statSync(target);
  const actual = statSync(file);
  if (wanted.uid === actual.uid && wanted.gid === actual.gid) return true;
  try {
    chownSync(file, wanted.uid, wanted.gid);
    return true;
  } catch {
    return false;
  }
}

/**
 * Replace `target` by renaming a complete owner-only file over it, so a
 * concurrent reader sees the old content or the new, never a partial file. The
 * new file keeps the old one's owner and group. Where the directory or the
 * owner does not allow that, the file is rewritten in place. An unchanged file
 * is not rewritten.
 */
function replaceFile(target: string, content: string): void {
  let current: string | undefined;
  try {
    current = readFileSync(target, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (current === content) {
    // A looser file left by an earlier version is still tightened.
    restrictExistingPathMode(target, PRIVATE_FILE_MODE);
    return;
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, {
      encoding: 'utf-8',
      mode: PRIVATE_FILE_MODE,
      flag: 'wx',
    });
    // The creation mode is subject to the umask.
    restrictExistingPathMode(temporary, PRIVATE_FILE_MODE);
    if (current !== undefined && !takeOwner(temporary, target))
      writeInPlace(target, content);
    else renameSync(temporary, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (!IN_PLACE_ERROR_CODES.has(code)) throw error;
    writeInPlace(target, content);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Write the coordination file (creates `.claude/`). Frontmatter only. */
export function writeLocalState(
  workspacePath: string,
  state: LocalState,
): void {
  const claimTtlMs = state.claimTtlMs;
  const target = filePath(workspacePath);
  // `.claude/` belongs to the host tool, so we do not force its mode; only the
  // coordination file we own is made owner-only (issue #292). It records the
  // per-workspace socket/db paths — not a secret, but part of the local trust
  // boundary.
  mkdirSync(path.dirname(target), { recursive: true });
  // Only derived paths belong to one directory; hand-written ones stay valid
  // wherever the file is.
  const owner =
    state.workspace ??
    ((state.db && isDerivedDb(workspacePath, state.db)) ||
    (state.socket && isDerivedSocket(workspacePath, state.socket))
      ? path.resolve(workspacePath)
      : undefined);
  const lines = [
    '---',
    `enabled: ${String(state.enabled)}`,
    ...(claimTtlMs !== undefined ? [claimTtlMs] : []),
    ...(state.socket ? [`socket: ${state.socket}`] : []),
    ...(state.db ? [`db: ${state.db}`] : []),
    ...(owner !== undefined ? [`workspace: ${owner}`] : []),
    `reap-after-ms: ${String(state.reapAfterMs ?? DEFAULT_REAP_AFTER_MS)}`,
    ...(state.lastBootFailureAt
      ? [`last-boot-failure-at: ${state.lastBootFailureAt}`]
      : []),
    '---',
    '',
    '> Local AgentMon coordination state. Gitignored; safe to delete (it is regenerated).',
    '',
  ];
  replaceFile(writeTarget(target), lines.join('\n'));
}
