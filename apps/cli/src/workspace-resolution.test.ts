import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultMonitorsDir,
  findWorkspaceRoot,
} from './workspace-resolution.js';

let root: string;

function directory(...parts: string[]): string {
  const target = path.join(root, ...parts);
  mkdirSync(target, { recursive: true });
  return target;
}

function enable(workspace: string): void {
  mkdirSync(path.join(workspace, '.claude'), { recursive: true });
  writeFileSync(path.join(workspace, '.claude', 'agentmonitors.local.md'), '');
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'am-root-')));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('findWorkspaceRoot (005 §1)', () => {
  it('takes the nearest directory holding either marker', () => {
    enable(root);
    const nested = directory('pkg');
    directory('pkg', '.claude', 'monitors');
    expect(findWorkspaceRoot(directory('data', 'deep'))).toBe(root);
    expect(findWorkspaceRoot(directory('pkg', 'src'))).toBe(nested);
  });

  it('keeps the current directory when nothing is marked', () => {
    const start = directory('a', '.claude');
    expect(findWorkspaceRoot(start)).toBe(start);
  });

  it.each(['directory', 'file'])('stops at a git root (.git %s)', (kind) => {
    enable(root);
    const repo = directory('repo');
    if (kind === 'directory') directory('repo', '.git');
    else writeFileSync(path.join(repo, '.git'), 'gitdir: elsewhere\n');
    const start = directory('repo', 'src');
    expect(findWorkspaceRoot(start)).toBe(start);
    enable(repo);
    expect(findWorkspaceRoot(start)).toBe(repo);
  });

  it('never climbs above the home directory', () => {
    const home = directory('home');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    enable(root);
    directory('.claude', 'monitors');
    const start = directory('home', 'notes');
    expect(findWorkspaceRoot(start)).toBe(start);
    expect(findWorkspaceRoot(home)).toBe(home);
    enable(home);
    expect(findWorkspaceRoot(start)).toBe(home);
  });

  it("ignores another user's marker above the current directory", () => {
    enable(root);
    const start = directory('data');
    const uid = process.getuid?.() ?? 0;
    vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    expect(findWorkspaceRoot(start)).toBe(start);
    // The current directory is the workspace whoever owns it.
    expect(findWorkspaceRoot(root)).toBe(root);
  });

  it.each(['', '.claude'])(
    'ignores a marker others could have planted (world-writable %j)',
    (part) => {
      enable(root);
      const start = directory('data');
      chmodSync(path.join(root, part), 0o1777);
      expect(findWorkspaceRoot(start)).toBe(start);
    },
  );

  it('does not treat user-level monitors as a project for directories below home', () => {
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    directory('.claude', 'monitors');
    const start = directory('notes');
    expect(findWorkspaceRoot(start)).toBe(start);
    // Enabling the home directory is an explicit choice.
    enable(root);
    expect(findWorkspaceRoot(start)).toBe(root);
  });

  it('reads the monitors of an explicitly named workspace', () => {
    expect(defaultMonitorsDir(root)).toBe(
      path.join(root, '.claude', 'monitors'),
    );
    expect(defaultMonitorsDir(process.cwd())).toBe('.claude/monitors');
  });
});
