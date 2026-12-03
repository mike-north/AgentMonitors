/** Workspace hook installation preserves user configuration and is repeatable. */
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  linkSync,
  statSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { installCodexHooks } from './codex-install.js';
import { initCommand } from './init.js';
import {
  buildCodexHookCommand,
  runningCodexCli,
} from '../codex-hook-command.js';

describe('Codex workspace hook installation', () => {
  it('preserves a same-shaped user command in a mixed group', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-owner-'));
    try {
      mkdirSync(path.join(root, '.codex'));
      const file = path.join(root, '.codex', 'hooks.json');
      const user = {
        type: 'command',
        command:
          "'/bin/bash' '/opt/team/audit.sh' hook deliver --host codex # agentmonitors",
      };
      writeFileSync(
        file,
        JSON.stringify({
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  user,
                  {
                    type: 'command',
                    command: 'agentmonitors hook deliver --host codex',
                  },
                ],
              },
            ],
          },
        }),
      );
      installCodexHooks(root);
      const handlers = JSON.parse(readFileSync(file, 'utf8')).hooks
        .UserPromptSubmit[0].hooks;
      expect(handlers).toHaveLength(2);
      expect(handlers[0]).toEqual(user);
      expect(handlers[1].command).not.toBe(
        'agentmonitors hook deliver --host codex',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('refuses duplicate migration if removing one would shift a user approval key', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-duplicate-'));
    try {
      mkdirSync(path.join(root, '.codex'));
      const file = path.join(root, '.codex', 'hooks.json');
      const home = path.join(root, 'home');
      mkdirSync(home);
      const approvalKey = `${file}:pre_tool_use:0:2`;
      const approval = `[hooks.state.${JSON.stringify(approvalKey)}]\ntrusted_hash = "sha256:user"\n`;
      writeFileSync(path.join(home, 'config.toml'), approval);
      const legacy = {
        type: 'command',
        command: 'agentmonitors hook deliver --host codex',
      };
      const user = { type: 'command', command: 'user-hook' };
      const raw = JSON.stringify({
        hooks: { PreToolUse: [{ hooks: [legacy, legacy, user] }] },
      });
      writeFileSync(file, raw);
      expect(() => installCodexHooks(root, home)).toThrow(
        /PreToolUse.*group.*0/i,
      );
      expect(readFileSync(file, 'utf8')).toBe(raw);
      expect(
        JSON.parse(readFileSync(file, 'utf8')).hooks.PreToolUse[0].hooks[2],
      ).toEqual(user);
      expect(readFileSync(path.join(home, 'config.toml'), 'utf8')).toBe(
        approval,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('refuses Windows before changing the workspace', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-windows-'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    if (!platform) throw new Error('Missing process platform descriptor');
    try {
      Object.defineProperty(process, 'platform', {
        value: 'win32',
        configurable: true,
      });
      expect(() => installCodexHooks(workspace)).toThrow(
        /POSIX-only.*Windows/i,
      );
      expect(readdirSync(workspace)).toEqual([]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  it('migrates a legacy handler in place and preserves its neighboring metadata', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-migrate-'));
    try {
      mkdirSync(path.join(workspace, '.git'));
      writeFileSync(
        path.join(workspace, '.git', 'HEAD'),
        'ref: refs/heads/main',
      );
      mkdirSync(path.join(workspace, '.codex'));
      const file = path.join(workspace, '.codex', 'hooks.json');
      writeFileSync(
        file,
        JSON.stringify({
          description: 'keep',
          hooks: {
            UserPromptSubmit: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: 'agentmonitors hook deliver --host codex',
                    statusMessage: null,
                  },
                  { type: 'command', command: 'other' },
                ],
              },
            ],
          },
        }),
      );
      installCodexHooks(workspace);
      const config = JSON.parse(readFileSync(file, 'utf8'));
      expect(config.description).toBe('keep');
      expect(config.hooks.UserPromptSubmit).toHaveLength(1);
      expect(config.hooks.UserPromptSubmit[0].hooks).toHaveLength(2);
      expect(config.hooks.UserPromptSubmit[0].hooks[0].command).not.toBe(
        'agentmonitors hook deliver --host codex',
      );
      expect(
        config.hooks.UserPromptSubmit[0].hooks[0].statusMessage,
      ).toBeNull();
      expect(config.hooks.UserPromptSubmit[0].hooks[1].command).toBe('other');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  it('does not duplicate a migrated handler when an equivalent installation is already present', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-migrate-'));
    try {
      installCodexHooks(workspace);
      const file = path.join(workspace, '.codex', 'hooks.json');
      const config = JSON.parse(readFileSync(file, 'utf8'));
      config.hooks.UserPromptSubmit.unshift({
        hooks: [
          {
            type: 'command',
            command: 'agentmonitors hook deliver --host codex',
          },
        ],
      });
      writeFileSync(file, JSON.stringify(config));
      installCodexHooks(workspace);
      const handlers = JSON.parse(
        readFileSync(file, 'utf8'),
      ).hooks.UserPromptSubmit.flatMap(
        (group: { hooks: unknown[] }) => group.hooks,
      );
      expect(handlers).toHaveLength(1);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  it('detects a real Git relative-paths worktree', ({ skip }) => {
    const help = spawnSync('git', ['worktree', 'add', '-h'], {
      encoding: 'utf8',
    });
    if (help.error) throw help.error;
    if (
      !`${help.stdout}${help.stderr}`.includes('relative-paths') ||
      !`${help.stdout}${help.stderr}`.includes('orphan')
    )
      skip();
    const root = mkdtempSync(path.join(tmpdir(), 'codex-git-worktree-'));
    try {
      const main = path.join(root, 'main');
      const checkout = path.join(root, 'checkout');
      mkdirSync(main);
      execFileSync('git', ['init', '--initial-branch=main', main], {
        stdio: 'pipe',
      });
      execFileSync(
        'git',
        [
          'worktree',
          'add',
          '--orphan',
          '-b',
          'fixture',
          '--relative-paths',
          checkout,
        ],
        { cwd: main, stdio: 'pipe' },
      );
      expect(() => installCodexHooks(checkout)).toThrow(main);
      expect(() =>
        readFileSync(path.join(checkout, '.codex', 'hooks.json')),
      ).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('refuses a relative linked worktree using Git reciprocal metadata', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-relative-'));
    try {
      const main = path.join(root, 'main');
      const checkout = path.join(root, 'checkout');
      const gitdir = path.join(main, '.git', 'worktrees', 'w');
      mkdirSync(gitdir, { recursive: true });
      mkdirSync(checkout);
      writeFileSync(path.join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(
        path.join(checkout, '.git'),
        `gitdir: ${path.relative(checkout, gitdir)}\n`,
      );
      writeFileSync(
        path.join(gitdir, 'gitdir'),
        `${path.relative(gitdir, path.join(checkout, '.git'))}\n`,
      );
      writeFileSync(path.join(gitdir, 'commondir'), '../..\n');
      expect(() => installCodexHooks(checkout)).toThrow(main);
      expect(() =>
        readFileSync(path.join(checkout, '.codex', 'hooks.json')),
      ).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('rejects floating JSON tokens for unsigned integer hook fields without rewriting', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-number-'));
    try {
      mkdirSync(path.join(root, '.codex'));
      const file = path.join(root, '.codex', 'hooks.json');
      for (const token of ['600.0', '6e2']) {
        const raw = `{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"user","timeout":${token}}]}]}}`;
        writeFileSync(file, raw);
        expect(() => installCodexHooks(root)).toThrow();
        expect(readFileSync(file, 'utf8')).toBe(raw);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('accepts finite floating MCP numbers and retains their original tokens', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-number-'));
    try {
      mkdirSync(path.join(root, '.codex'));
      const file = path.join(root, '.codex', 'hooks.json');
      writeFileSync(
        file,
        '{"hooks":{"Stop":[{"hooks":[{"type":"mcp_tool","server":"s","tool":"t","input":{"value":1e20}}]}]}}',
      );
      expect(installCodexHooks(root)).toBe(true);
      expect(readFileSync(file, 'utf8')).toContain('1e20');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('replaces a hard-linked file without changing its other name or mode', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-atomic-'));
    try {
      const workspace = path.join(root, 'workspace');
      mkdirSync(path.join(workspace, '.codex'), { recursive: true });
      const file = path.join(workspace, '.codex', 'hooks.json');
      const shared = path.join(root, 'shared');
      writeFileSync(shared, '{"description":"shared"}', { mode: 0o640 });
      linkSync(shared, file);
      expect(installCodexHooks(workspace)).toBe(true);
      expect(readFileSync(shared, 'utf8')).toBe('{"description":"shared"}');
      expect(statSync(file).mode & 0o777).toBe(0o640);
      expect(statSync(file).ino).not.toBe(statSync(shared).ino);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('keeps the original file when writing the replacement fails', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-atomic-'));
    try {
      mkdirSync(path.join(root, '.codex'));
      const file = path.join(root, '.codex', 'hooks.json');
      writeFileSync(file, '{"description":"original"}');
      expect(() =>
        installCodexHooks(root, path.join(root, 'home'), (fd) => {
          writeFileSync(fd, 'partial');
          throw new Error('injected write failure');
        }),
      ).toThrow(/injected write failure/);
      expect(readFileSync(file, 'utf8')).toBe('{"description":"original"}');
      expect(readdirSync(path.join(root, '.codex'))).toEqual(['hooks.json']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each(['submodule', 'separate'])(
    'installs locally for a regular .git pointer: %s',
    (kind) => {
      const root = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
      try {
        const workspace = path.join(root, 'checkout');
        const gitdir = path.join(
          root,
          kind === 'submodule' ? 'modules/module' : 'external.git',
        );
        mkdirSync(workspace);
        mkdirSync(gitdir, { recursive: true });
        writeFileSync(path.join(workspace, '.git'), `gitdir: ${gitdir}\n`);
        expect(installCodexHooks(workspace)).toBe(true);
        expect(
          readFileSync(path.join(workspace, '.codex', 'hooks.json'), 'utf8'),
        ).toContain('session-start');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('refuses a hooks file symlink into the effective Codex home', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(path.join(workspace, '.codex'), { recursive: true });
      mkdirSync(home);
      const globalFile = path.join(home, 'hooks.json');
      writeFileSync(globalFile, '{}');
      symlinkSync(globalFile, path.join(workspace, '.codex', 'hooks.json'));
      expect(() => installCodexHooks(workspace, home)).toThrow(
        /symlink|Codex home/i,
      );
      expect(readFileSync(globalFile, 'utf8')).toBe('{}');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('preserves an existing MCP integer exactly during a merge', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      mkdirSync(path.join(root, '.codex'));
      const file = path.join(root, '.codex', 'hooks.json');
      writeFileSync(
        file,
        '{"hooks":{"Stop":[{"hooks":[{"type":"mcp_tool","server":"s","tool":"t","input":{"id":9007199254740993}}]}]}}',
      );
      installCodexHooks(root);
      expect(readFileSync(file, 'utf8')).toContain('9007199254740993');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('accepts the maximum TOML-representable signed integer without rounding', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      mkdirSync(path.join(root, '.codex'));
      const file = path.join(root, '.codex', 'hooks.json');
      writeFileSync(
        file,
        '{"hooks":{"Stop":[{"hooks":[{"type":"mcp_tool","server":"s","tool":"t","input":{"id":9223372036854775807}}]}]}}',
      );
      installCodexHooks(root);
      expect(readFileSync(file, 'utf8')).toContain('9223372036854775807');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('recognizes the default additional context limit as equivalent', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      mkdirSync(path.join(root, '.codex'));
      const file = path.join(root, '.codex', 'hooks.json');
      writeFileSync(
        file,
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: 'agentmonitors hook deliver --host codex',
                    additionalContextLimit: 2500,
                  },
                ],
              },
            ],
          },
        }),
      );
      installCodexHooks(root);
      expect(
        JSON.parse(readFileSync(file, 'utf8')).hooks.PreToolUse,
      ).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('recognizes default SessionEnd timeout and null aliased options', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      mkdirSync(path.join(root, '.codex'));
      const file = path.join(root, '.codex', 'hooks.json');
      writeFileSync(
        file,
        JSON.stringify({
          hooks: {
            SessionEnd: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: 'agentmonitors hook session-end --host codex',
                    command_windows: null,
                    timeout: 1,
                    async: false,
                    statusMessage: null,
                    additionalContextLimit: 123,
                  },
                ],
              },
            ],
          },
        }),
      );
      installCodexHooks(root);
      expect(
        JSON.parse(readFileSync(file, 'utf8')).hooks.SessionEnd,
      ).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('bootstraps through the CLI option and describes automatic startup', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-init-'));
    const cwd = process.cwd();
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      process.chdir(workspace);
      await initCommand.parseAsync(['--host', 'codex', '--enable-only'], {
        from: 'user',
      });
      expect(
        readFileSync(path.join(workspace, '.codex', 'hooks.json'), 'utf8'),
      ).toContain(' hook session-start --host codex');
      expect(output.mock.calls.flat().join('\n')).toContain(
        'Codex SessionStart registers the session',
      );
      expect(output).toHaveBeenCalledWith(
        'Accept the folder-trust prompt in the Codex TUI for this workspace so project hooks can load.',
      );
      expect(output.mock.calls.flat().join('\n')).toMatch(/approve.*hooks/i);
    } finally {
      process.chdir(cwd);
      output.mockRestore();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  it('preserves user hooks and is idempotent', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      mkdirSync(path.join(workspace, '.codex'));
      const file = path.join(workspace, '.codex', 'hooks.json');
      const user = { type: 'command', command: 'my-hook' };
      writeFileSync(
        file,
        JSON.stringify({
          description: 'User hooks',
          hooks: { SessionStart: [{ hooks: [user] }] },
        }),
      );
      installCodexHooks(workspace);
      const first = readFileSync(file, 'utf8');
      const parsed = JSON.parse(first) as {
        description: string;
        hooks: Record<string, { hooks: { command: string }[] }[]>;
      };
      expect(parsed.description).toBe('User hooks');
      expect(parsed.hooks['SessionStart']?.[0]?.hooks).toContainEqual(user);
      expect(
        parsed.hooks['SessionStart']
          ?.flatMap((group) => group.hooks)
          .map((hook) => hook.command),
      ).toContain(
        buildCodexHookCommand(
          runningCodexCli().node,
          runningCodexCli().entry,
          'session-start',
        ),
      );
      installCodexHooks(workspace);
      expect(readFileSync(file, 'utf8')).toBe(first);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('refuses invalid known events and unknown top-level fields without rewriting', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      mkdirSync(path.join(workspace, '.codex'));
      const file = path.join(workspace, '.codex', 'hooks.json');
      for (const config of [
        { extra: true },
        { hooks: { Stop: [{ hooks: [{ type: 'command' }] }] } },
      ]) {
        const original = JSON.stringify(config);
        writeFileSync(file, original);
        expect(() => installCodexHooks(workspace)).toThrow();
        expect(readFileSync(file, 'utf8')).toBe(original);
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  it('recognizes wildcard and ignored matchers and default execution settings', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      mkdirSync(path.join(workspace, '.codex'));
      const file = path.join(workspace, '.codex', 'hooks.json');
      const command = 'agentmonitors hook deliver --host codex';
      writeFileSync(
        file,
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command,
                    async: false,
                    timeout: 600,
                    commandWindows: null,
                    statusMessage: null,
                    additionalContextLimit: 2500,
                  },
                ],
              },
            ],
            UserPromptSubmit: [
              { matcher: 'anything', hooks: [{ type: 'command', command }] },
            ],
          },
        }),
      );
      installCodexHooks(workspace);
      const hooks = JSON.parse(readFileSync(file, 'utf8')).hooks;
      expect(hooks.PreToolUse).toHaveLength(1);
      expect(hooks.UserPromptSubmit).toHaveLength(1);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  it('refuses the effective Codex home, including a symlink, without modifying it', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      symlinkSync(home, path.join(workspace, '.codex'));
      expect(() => installCodexHooks(workspace, home)).toThrow(/Codex home/i);
      expect(() => readFileSync(path.join(home, 'hooks.json'))).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('refuses a missing home reached through a workspace parent symlink', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      const actual = path.join(root, 'actual');
      const alias = path.join(root, 'alias');
      mkdirSync(actual);
      symlinkSync(actual, alias);
      expect(() =>
        installCodexHooks(alias, path.join(actual, '.codex')),
      ).toThrow(/Codex home/i);
      expect(() =>
        readFileSync(path.join(actual, '.codex', 'hooks.json')),
      ).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('refuses a linked worktree and names the main checkout', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      const main = path.join(root, 'main');
      const workspace = path.join(root, 'worktree');
      const gitdir = path.join(main, '.git', 'worktrees', 'w');
      mkdirSync(gitdir, { recursive: true });
      mkdirSync(workspace);
      writeFileSync(path.join(main, '.git', 'HEAD'), 'ref: refs/heads/main');
      writeFileSync(path.join(workspace, '.git'), `gitdir: ${gitdir}\n`);
      writeFileSync(path.join(gitdir, 'gitdir'), path.join(workspace, '.git'));
      writeFileSync(path.join(gitdir, 'commondir'), '../..');
      expect(() => installCodexHooks(workspace)).toThrow(
        /init --host codex[\s\S]*\.codex[\s\S]*init --enable-only/,
      );
      expect(() =>
        readFileSync(path.join(workspace, '.codex', 'hooks.json')),
      ).toThrow();
      expect(() =>
        readFileSync(path.join(main, '.codex', 'hooks.json')),
      ).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('identifies a linked worktree whose main checkout uses a separate git directory', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      const main = path.join(root, 'main');
      const workspace = path.join(root, 'worktree');
      const common = path.join(main, 'repository.git');
      const gitdir = path.join(common, 'worktrees', 'w');
      mkdirSync(gitdir, { recursive: true });
      mkdirSync(workspace);
      writeFileSync(path.join(main, '.git'), `gitdir: ${common}\n`);
      writeFileSync(path.join(workspace, '.git'), `gitdir: ${gitdir}\n`);
      writeFileSync(path.join(gitdir, 'gitdir'), path.join(workspace, '.git'));
      writeFileSync(path.join(gitdir, 'commondir'), '../..');
      expect(() => installCodexHooks(workspace)).toThrow(main);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses malformed configuration without overwriting it', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      mkdirSync(path.join(workspace, '.codex'));
      const file = path.join(workspace, '.codex', 'hooks.json');
      writeFileSync(file, '{broken');
      expect(() => installCodexHooks(workspace)).toThrow();
      expect(readFileSync(file, 'utf8')).toBe('{broken');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('refuses a null hooks member without replacing it', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      mkdirSync(path.join(workspace, '.codex'));
      const file = path.join(workspace, '.codex', 'hooks.json');
      const original = '{"hooks":null}';
      writeFileSync(file, original);
      expect(() => installCodexHooks(workspace)).toThrow();
      expect(readFileSync(file, 'utf8')).toBe(original);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('adds an unrestricted handler when the same command has a matcher', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      mkdirSync(path.join(workspace, '.codex'));
      const file = path.join(workspace, '.codex', 'hooks.json');
      const command = 'agentmonitors hook deliver --host codex';
      writeFileSync(
        file,
        JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: 'Shell', hooks: [{ type: 'command', command }] },
            ],
          },
        }),
      );
      installCodexHooks(workspace);
      const config = JSON.parse(readFileSync(file, 'utf8')) as {
        hooks: { PreToolUse: unknown[] };
      };
      expect(config.hooks.PreToolUse).toContainEqual({
        hooks: [
          {
            type: 'command',
            command: buildCodexHookCommand(
              runningCodexCli().node,
              runningCodexCli().entry,
              'deliver',
            ),
          },
        ],
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  it('adds a standard handler when the same command has custom execution options', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-install-'));
    try {
      mkdirSync(path.join(workspace, '.codex'));
      const file = path.join(workspace, '.codex', 'hooks.json');
      const command = 'agentmonitors hook deliver --host codex';
      writeFileSync(
        file,
        JSON.stringify({
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: 'command', command, async: true }] },
            ],
          },
        }),
      );
      installCodexHooks(workspace);
      const config = JSON.parse(readFileSync(file, 'utf8')) as {
        hooks: { UserPromptSubmit: unknown[] };
      };
      expect(config.hooks.UserPromptSubmit).toContainEqual({
        hooks: [
          {
            type: 'command',
            command: buildCodexHookCommand(
              runningCodexCli().node,
              runningCodexCli().entry,
              'deliver',
            ),
          },
        ],
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
