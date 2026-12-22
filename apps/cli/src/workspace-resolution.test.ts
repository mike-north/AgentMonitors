import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findWorkspaceRoot } from './workspace-resolution.js';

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

  it('does not treat user-level monitors as a project for directories below home', () => {
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    directory('.claude', 'monitors');
    const start = directory('notes');
    expect(findWorkspaceRoot(start)).toBe(start);
    // Enabling the home directory is an explicit choice.
    enable(root);
    expect(findWorkspaceRoot(start)).toBe(root);
  });
});
