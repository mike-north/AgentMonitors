/** The persisted command is a shell-safe, reversible identity for the installing CLI. */
import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildCodexHookCommand,
  parseCodexHookCommand,
  assertPersistentCodexEntry,
  inspectCodexHookCommand,
  runningCodexCli,
} from './codex-hook-command.js';

describe('Codex hook command identity', () => {
  it('accepts its own below-floor development entry by realpath while rejecting a different old CLI', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-self-version-'));
    const originalRead = fs.readFileSync;
    const ownManifest = path.resolve('package.json');
    let ownVersion = '0.13.1';
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...args: unknown[]
    ) => {
      if (file === ownManifest)
        return JSON.stringify({
          name: '@agentmonitors/cli',
          version: ownVersion,
        });
      return originalRead(file, ...(args as [BufferEncoding]));
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    try {
      const own = runningCodexCli();
      const alias = path.join(root, 'self.cjs');
      symlinkSync(own.entry, alias);
      for (const version of ['0.13.1', '0.14.0-rc.1']) {
        ownVersion = version;
        expect(
          inspectCodexHookCommand(
            buildCodexHookCommand(own.node, alias, 'deliver'),
          ).kind,
        ).toBe('current');
      }
      expect(spy).toHaveBeenCalledWith(ownManifest, 'utf8');
      const other = path.join(root, 'other', 'dist', 'index.cjs');
      mkdirSync(path.dirname(other), { recursive: true });
      writeFileSync(other, '');
      writeFileSync(
        path.join(root, 'other', 'package.json'),
        JSON.stringify({ name: '@agentmonitors/cli', version: '0.13.1' }),
      );
      expect(
        inspectCodexHookCommand(
          buildCodexHookCommand(own.node, other, 'deliver'),
        ).kind,
      ).toBe('version');
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('round trips shell metacharacters and passes both paths as literal arguments', () => {
    const node = "/tmp/node with 'quotes' $d";
    const entry = "/tmp/cli's $(echo no)/index.cjs";
    const command = buildCodexHookCommand(node, entry, 'deliver');
    expect(parseCodexHookCommand(command)).toEqual({
      node,
      entry,
      action: 'deliver',
    });
    const capture = command.replace(
      /^'[^']*(?:'\\''[^']*)*'/,
      "printf '%s\\n'",
    );
    const result = spawnSync('/bin/sh', ['-c', capture], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout.split('\n')[0]).toBe(entry);
  });
  it('rejects noncanonical commands and shell syntax', () => {
    expect(
      parseCodexHookCommand(
        "'/bin/node' '/opt/tool.js' hook deliver --host codex",
      ),
    ).toBeUndefined();
    expect(
      parseCodexHookCommand(
        "'/bin/node' '/opt/tool.js' hook deliver --host codex # agentmonitors:codex-hook:v1",
      ),
    ).toEqual({ node: '/bin/node', entry: '/opt/tool.js', action: 'deliver' });
    expect(
      parseCodexHookCommand("'node' 'entry' hook deliver --host codex; echo x"),
    ).toBeUndefined();
    expect(
      parseCodexHookCommand('agentmonitors hook deliver --host codex'),
    ).toBeUndefined();
  });
  it.each([
    '/cache/_npx/123/node_modules/@agentmonitors/cli/dist/index.cjs',
    '/cache/pnpm/dlx/abcdef/123-456/node_modules/.pnpm/@agentmonitors+cli/node_modules/@agentmonitors/cli/dist/index.cjs',
    '/tmp/xfs-abcd1234/dlx-123/node_modules/@agentmonitors/cli/dist/index.cjs',
    '/cache/.bunx-501/@agentmonitors/cli/node_modules/@agentmonitors/cli/dist/index.cjs',
    '/tmp/bunx-501-agentmonitors/node_modules/@agentmonitors/cli/dist/index.cjs',
    '/tmp/bunx-501-@scope/package/node_modules/@agentmonitors/cli/dist/index.cjs',
  ])('refuses known temporary runner cache %s', (entry) => {
    expect(() => assertPersistentCodexEntry(entry)).toThrow(
      /cache.*clear|clear.*cache/i,
    );
  });
  it('refuses a Yarn archive but permits a persistent directory ending in .zip', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-zip-'));
    try {
      const archive = path.join(root, 'archive.zip');
      writeFileSync(archive, 'archive');
      expect(() =>
        assertPersistentCodexEntry(
          path.join(archive, 'node_modules/cli/index.cjs'),
        ),
      ).toThrow(/cache/i);
      expect(() =>
        assertPersistentCodexEntry(
          path.join(archive, 'lib/node_modules/cli/index.cjs'),
        ),
      ).toThrow(/cache/i);
      const directory = path.join(root, 'workspace.zip');
      mkdirSync(
        path.join(directory, 'lib/node_modules/@agentmonitors/cli/dist'),
        { recursive: true },
      );
      const entry = path.join(
        directory,
        'lib/node_modules/@agentmonitors/cli/dist/index.cjs',
      );
      writeFileSync(entry, '');
      expect(() => assertPersistentCodexEntry(entry)).not.toThrow();
      expect(() =>
        assertPersistentCodexEntry(
          path.join(directory, 'node_modules/cli/index.cjs'),
        ),
      ).not.toThrow();
      const inner = path.join(
        directory,
        'node_modules/project/.yarn/cache/cli.zip',
      );
      mkdirSync(path.dirname(inner), { recursive: true });
      writeFileSync(inner, 'archive');
      expect(() =>
        assertPersistentCodexEntry(
          path.join(inner, 'node_modules/cli/index.cjs'),
        ),
      ).toThrow(/cache/i);
      const newlineArchive = path.join(root, 'line\nbreak', 'cli.zip');
      mkdirSync(path.dirname(newlineArchive), { recursive: true });
      writeFileSync(newlineArchive, 'archive');
      expect(() =>
        assertPersistentCodexEntry(
          path.join(newlineArchive, 'node_modules/cli/index.cjs'),
        ),
      ).toThrow(/cache/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('allows a persistent package path containing a similar name', () => {
    expect(() =>
      assertPersistentCodexEntry(
        '/opt/dlx-tools/node_modules/@agentmonitors/cli/dist/index.cjs',
      ),
    ).not.toThrow();
  });
  it.each([
    '/opt/.bunx-501/backups/team/npm/lib/node_modules/@agentmonitors/cli/dist/index.cjs',
    '/opt/bunx-501-x/backups/team/npm/lib/node_modules/@agentmonitors/cli/dist/index.cjs',
  ])('allows nested persistent prefix %s', (entry) => {
    expect(() => assertPersistentCodexEntry(entry)).not.toThrow();
  });
  it('refuses backslash paths for either command argument', () => {
    expect(() =>
      buildCodexHookCommand('/tmp/no\\de', '/tmp/entry', 'deliver'),
    ).toThrow(/backslash/i);
    expect(() =>
      buildCodexHookCommand('/tmp/node', '/tmp/ent\\ry', 'deliver'),
    ).toThrow(/backslash/i);
  });
  it.each([
    ['0.13.99', 'version'],
    ['0.14.0-rc.1', 'version'],
    ['0.14.0', 'different'],
    ['0.14.0+build.1', 'different'],
    ['0.14.1-rc.1', 'different'],
    ['0.15.0-beta.1', 'different'],
    ['0.14.0+', 'version'],
    ['00.14.0', 'version'],
    ['0.15.0-01', 'version'],
  ])('classifies SemVer %s as %s', (version, expected) => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-semver-'));
    try {
      const entry = path.join(root, 'dist', 'index.cjs');
      mkdirSync(path.dirname(entry));
      writeFileSync(entry, '');
      writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ name: '@agentmonitors/cli', version }),
      );
      expect(
        inspectCodexHookCommand(
          buildCodexHookCommand(
            realpathSync(process.execPath),
            entry,
            'deliver',
          ),
        ).kind,
      ).toBe(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([
    '/opt/my-bunx-tools/node_modules/@agentmonitors/cli/dist/index.cjs',
    '/home/user/.bun/install/global/node_modules/@agentmonitors/cli/dist/index.cjs',
    '/opt/.bunx-not-a-uid/pkg/node_modules/@agentmonitors/cli/dist/index.cjs',
  ])('allows a persistent Bun-related path %s', (entry) => {
    expect(() => assertPersistentCodexEntry(entry)).not.toThrow();
  });
  it('classifies legacy, missing and non-executable files, package identity and version, and a different CLI', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-command-'));
    try {
      const node = path.join(root, 'node');
      const entry = path.join(root, 'dist', 'index.cjs');
      const command = buildCodexHookCommand(node, entry, 'deliver');
      expect(
        inspectCodexHookCommand('agentmonitors hook deliver --host codex').kind,
      ).toBe('legacy');
      expect(inspectCodexHookCommand(command).kind).toBe('node');
      writeFileSync(node, '');
      chmodSync(node, 0o600);
      expect(inspectCodexHookCommand(command).kind).toBe('node');
      chmodSync(node, 0o700);
      expect(inspectCodexHookCommand(command).kind).toBe('entry');
      mkdirSync(path.dirname(entry));
      writeFileSync(entry, '');
      writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ name: 'wrong', version: '9.0.0' }),
      );
      expect(inspectCodexHookCommand(command).kind).toBe('package');
      writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ name: '@agentmonitors/cli', version: '0.13.1' }),
      );
      expect(inspectCodexHookCommand(command).kind).toBe('version');
      writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ name: '@agentmonitors/cli', version: '0.14.0' }),
      );
      expect(inspectCodexHookCommand(command).kind).toBe('different');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('does not read an entry inside a symlinked forbidden home', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-home-'));
    try {
      const home = path.join(root, 'home');
      const alias = path.join(root, 'alias');
      mkdirSync(home);
      symlinkSync(home, alias);
      const entry = path.join(home, 'index.cjs');
      writeFileSync(entry, '');
      const command = buildCodexHookCommand(
        realpathSync(process.execPath),
        entry,
        'deliver',
      );
      expect(inspectCodexHookCommand(command, alias).kind).toBe('entry');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
