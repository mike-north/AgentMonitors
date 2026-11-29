/** Diagnose workspace hook trust without opening Codex credentials. */
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { installCodexHooks } from './commands/codex-install.js';
import { initCommand } from './commands/init.js';
import { checkCodexHooks } from './codex-hook-check.js';
import { readLocalState } from './local-state.js';
import { vi } from 'vitest';

/** A configured fixture models a workspace that has opted in to monitoring. */
function installEnabledCodexHooks(workspace: string): void {
  installCodexHooks(workspace);
  mkdirSync(path.join(workspace, '.claude'), { recursive: true });
  writeFileSync(
    path.join(workspace, '.claude', 'agentmonitors.local.md'),
    '---\nenabled: true\n---\n',
  );
}

describe('Codex workspace hook trust', () => {
  it('requires local opt-in once Codex hooks are installed in an ordinary checkout', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-check-'));
    try {
      const home = path.join(root, 'home');
      mkdirSync(home);
      installCodexHooks(root);
      expect(checkCodexHooks(root, home)).toMatchObject({
        status: 'fail',
        remediation: expect.stringContaining('init --enable-only'),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([
    ['hooks = false', 'hooks = true', false],
    ['hooks = true', 'hooks = false', true],
    ['codex_hooks = false', 'codex_hooks = true', false],
    ['hooks = false', 'codex_hooks = true', true],
    ['codex_hooks = false', 'hooks = true', false],
  ])(
    'applies trusted project feature settings over user config: %s / %s',
    (user, project, disabled) => {
      const root = mkdtempSync(path.join(tmpdir(), 'codex-check-'));
      try {
        const workspace = path.join(root, 'workspace');
        const home = path.join(root, 'home');
        mkdirSync(workspace);
        mkdirSync(home);
        installCodexHooks(workspace);
        mkdirSync(path.join(workspace, '.claude'));
        writeFileSync(
          path.join(workspace, '.claude', 'agentmonitors.local.md'),
          '---\nenabled: true\n---\n',
        );
        writeFileSync(
          path.join(home, 'config.toml'),
          `[features]\n${user}\n[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`,
        );
        writeFileSync(
          path.join(workspace, '.codex', 'config.toml'),
          `[features]\n${project}\n`,
        );
        expect(checkCodexHooks(workspace, home).detail).toMatch(
          disabled ? /feature is disabled/i : /hook.*approval/i,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('reports feature enablement unconfirmed when trusted project config is unreadable', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-check-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      installCodexHooks(workspace);
      mkdirSync(path.join(workspace, '.claude'));
      writeFileSync(
        path.join(workspace, '.claude', 'agentmonitors.local.md'),
        '---\nenabled: true\n---\n',
      );
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`,
      );
      writeFileSync(
        path.join(workspace, '.codex', 'config.toml'),
        '[features\n',
      );
      expect(checkCodexHooks(workspace, home)).toMatchObject({
        status: 'fail',
        detail: expect.stringMatching(/feature.*unconfirmed/i),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('does not read a project config symlink into Codex credentials', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-check-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      installCodexHooks(workspace);
      mkdirSync(path.join(workspace, '.claude'));
      writeFileSync(
        path.join(workspace, '.claude', 'agentmonitors.local.md'),
        '---\nenabled: true\n---\n',
      );
      writeFileSync(path.join(home, 'auth.json'), 'secret');
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`,
      );
      symlinkSync(
        path.join(home, 'auth.json'),
        path.join(workspace, '.codex', 'config.toml'),
      );
      const opened: string[] = [];
      const result = checkCodexHooks(workspace, home, (file) => {
        opened.push(file);
        return readFileSync(file, 'utf8');
      });
      expect(result).toMatchObject({
        status: 'fail',
        detail: expect.stringMatching(/feature.*unconfirmed/i),
      });
      expect(
        opened.filter((file) => file.startsWith(`${home}${path.sep}`)),
      ).toEqual([path.join(home, 'config.toml')]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each(['[features]\nhooks = false\n', 'model = "example"\n'])(
    'reports missing approvals while the ancestor feature layer is unconfirmed: %s',
    (ancestorConfig) => {
      const root = mkdtempSync(path.join(tmpdir(), 'codex-check-'));
      try {
        const project = path.join(root, 'project');
        const workspace = path.join(project, 'nested');
        const home = path.join(root, 'home');
        mkdirSync(path.join(project, '.git'), { recursive: true });
        writeFileSync(
          path.join(project, '.git', 'HEAD'),
          'ref: refs/heads/main',
        );
        mkdirSync(path.join(project, '.codex'));
        writeFileSync(
          path.join(project, '.codex', 'config.toml'),
          ancestorConfig,
        );
        mkdirSync(workspace);
        mkdirSync(home);
        installCodexHooks(workspace);
        mkdirSync(path.join(workspace, '.claude'));
        writeFileSync(
          path.join(workspace, '.claude', 'agentmonitors.local.md'),
          '---\nenabled: true\n---\n',
        );
        writeFileSync(
          path.join(home, 'config.toml'),
          `[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`,
        );
        const result = checkCodexHooks(workspace, home);
        expect(result).toMatchObject({
          status: 'fail',
          detail: expect.stringMatching(/approval/i),
        });
        expect(result.detail).toMatch(/feature.*unconfirmed/i);
        expect(result.remediation).toMatch(/approve/i);
        const hookFile = path.join(workspace, '.codex', 'hooks.json');
        const hooks = JSON.parse(readFileSync(hookFile, 'utf8'))
          .hooks as Record<string, { hooks: { command: string }[] }[]>;
        const states = Object.entries(hooks).flatMap(([event, groups]) => {
          const label = event.replace(
            /[A-Z]/g,
            (letter, offset: number) =>
              `${offset ? '_' : ''}${letter.toLowerCase()}`,
          );
          const identity = {
            event_name: label,
            hooks: [
              {
                async: false,
                command: groups[0]?.hooks[0]?.command,
                timeout: event === 'SessionEnd' ? 1 : 600,
                type: 'command',
              },
            ],
          };
          const hash = createHash('sha256')
            .update(JSON.stringify(identity))
            .digest('hex');
          return [
            `[hooks.state.${JSON.stringify(`${hookFile}:${label}:0:0`)}]`,
            `trusted_hash = "sha256:${hash}"`,
          ];
        });
        writeFileSync(
          path.join(home, 'config.toml'),
          [
            `[projects.${JSON.stringify(project)}]`,
            'trust_level = "trusted"',
            ...states,
          ].join('\n'),
        );
        expect(checkCodexHooks(workspace, home)).toMatchObject({
          status: 'idle',
          detail: expect.stringMatching(/feature.*unconfirmed/i),
        });
        delete hooks['PostToolUse'];
        writeFileSync(hookFile, JSON.stringify({ hooks }));
        const incomplete = checkCodexHooks(workspace, home);
        expect(incomplete).toMatchObject({
          status: 'fail',
          detail: expect.stringMatching(/incomplete/i),
        });
        expect(incomplete.detail).toMatch(/feature.*unconfirmed/i);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('qualifies disabled feature observations with the profile limitation', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-profile-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      installEnabledCodexHooks(workspace);
      writeFileSync(
        path.join(home, 'config.toml'),
        `[features]\nhooks = false\n[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`,
      );
      const result = checkCodexHooks(workspace, home);
      expect(result.status).toBe('fail');
      expect(result.detail).toMatch(/inspected/i);
      expect(result.detail).toMatch(/profile.*override/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('inspects an in-workspace .codex directory symlink after installation', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-check-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      mkdirSync(path.join(workspace, 'local-config'));
      symlinkSync(
        path.join(workspace, 'local-config'),
        path.join(workspace, '.codex'),
      );
      installCodexHooks(workspace, home);
      mkdirSync(path.join(workspace, '.claude'));
      writeFileSync(
        path.join(workspace, '.claude', 'agentmonitors.local.md'),
        '---\nenabled: true\n---\n',
      );
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`,
      );
      expect(checkCodexHooks(workspace, home).detail).toMatch(
        /hook.*approval/i,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each(['outside', 'home'])(
    'rejects a .codex directory that resolves to %s',
    (targetKind) => {
      const root = mkdtempSync(path.join(tmpdir(), 'codex-check-'));
      try {
        const workspace = path.join(root, 'workspace');
        const home = path.join(root, 'home');
        const outside = path.join(root, 'outside');
        mkdirSync(workspace);
        mkdirSync(home);
        mkdirSync(outside);
        const target = targetKind === 'home' ? home : outside;
        writeFileSync(path.join(target, 'hooks.json'), '{}');
        symlinkSync(target, path.join(workspace, '.codex'));
        expect(() => installCodexHooks(workspace, home)).toThrow();
        const opened: string[] = [];
        expect(
          checkCodexHooks(
            workspace,
            home,
            (file) => {
              opened.push(file);
              return readFileSync(file, 'utf8');
            },
            true,
          ).status,
        ).toBe('fail');
        expect(opened).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('reports the main checkout in remediation for malformed linked hooks', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-check-'));
    try {
      const main = path.join(root, 'main');
      const workspace = path.join(root, 'checkout');
      const home = path.join(root, 'home');
      const gitdir = path.join(main, '.git', 'worktrees', 'w');
      mkdirSync(gitdir, { recursive: true });
      mkdirSync(workspace);
      mkdirSync(home);
      mkdirSync(path.join(main, '.codex'));
      writeFileSync(path.join(main, '.git', 'HEAD'), 'ref: refs/heads/main');
      writeFileSync(path.join(workspace, '.git'), `gitdir: ${gitdir}\n`);
      writeFileSync(path.join(gitdir, 'gitdir'), path.join(workspace, '.git'));
      writeFileSync(path.join(gitdir, 'commondir'), '../..');
      writeFileSync(path.join(main, '.codex', 'hooks.json'), '{broken');
      expect(
        checkCodexHooks(workspace, home, undefined, true).remediation,
      ).toContain(main);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('skips missing and malformed unrelated Codex hooks in an opted-in Claude workspace', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-check-'));
    try {
      mkdirSync(path.join(root, '.claude'));
      writeFileSync(
        path.join(root, '.claude', 'agentmonitors.local.md'),
        '---\nenabled: true\n---\n',
      );
      expect(checkCodexHooks(root, path.join(root, 'home')).status).toBe(
        'skip',
      );
      mkdirSync(path.join(root, '.codex'));
      writeFileSync(path.join(root, '.codex', 'hooks.json'), '{unrelated');
      expect(checkCodexHooks(root, path.join(root, 'home')).status).toBe(
        'skip',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([
    ['codex_hooks = false', true],
    ['codex_hooks = true', false],
    ['hooks = false', true],
    ['hooks = true', false],
    ['codex_hooks = false\nhooks = true', false],
    ['codex_hooks = true\nhooks = false', true],
    ['codex_hooks = false\nhooks = false', true],
    ['codex_hooks = true\nhooks = true', false],
  ])('applies Codex feature alias precedence: %s', (settings, disabled) => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-check-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      installEnabledCodexHooks(workspace);
      writeFileSync(
        path.join(home, 'config.toml'),
        `[features]\n${settings}\n[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`,
      );
      expect(checkCodexHooks(workspace, home).detail).toMatch(
        disabled ? /feature is disabled/i : /hook.*approval/i,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('directs missing linked hooks to the main checkout and local opt-in', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-check-'));
    try {
      const main = path.join(root, 'main');
      const workspace = path.join(root, 'checkout');
      const home = path.join(root, 'home');
      const gitdir = path.join(main, '.git', 'worktrees', 'w');
      mkdirSync(gitdir, { recursive: true });
      mkdirSync(workspace);
      mkdirSync(home);
      writeFileSync(path.join(main, '.git', 'HEAD'), 'ref: refs/heads/main');
      writeFileSync(
        path.join(workspace, '.git'),
        `gitdir: ${path.relative(workspace, gitdir)}\n`,
      );
      writeFileSync(
        path.join(gitdir, 'gitdir'),
        `${path.relative(gitdir, path.join(workspace, '.git'))}\n`,
      );
      writeFileSync(path.join(gitdir, 'commondir'), '../..');
      const result = checkCodexHooks(workspace, home, undefined, true);
      expect(result.remediation).toContain(main);
      expect(result.remediation).toContain('init --host codex');
      expect(result.remediation).toContain('init --enable-only');
      mkdirSync(path.join(workspace, '.codex'));
      writeFileSync(
        path.join(workspace, '.codex', 'hooks.json'),
        '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"agentmonitors hook session-start --host codex"}]}]}}',
      );
      expect(checkCodexHooks(workspace, home).status).toBe('fail');
      installCodexHooks(main);
      const file = path.join(main, '.codex', 'hooks.json');
      const config = JSON.parse(readFileSync(file, 'utf8'));
      delete config.hooks.PostToolUse;
      writeFileSync(file, JSON.stringify(config));
      mkdirSync(path.join(workspace, '.claude'));
      writeFileSync(
        path.join(workspace, '.claude', 'agentmonitors.local.md'),
        '---\nenabled: true\n---\n',
      );
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(main)}]\ntrust_level = "trusted"\n`,
      );
      const partial = checkCodexHooks(workspace, home, undefined, true);
      expect(partial.remediation).toContain(main);
      expect(partial.remediation).toContain('init --enable-only');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each(['modules/module', 'repository.git'])(
    'checks local hooks for a regular Git pointer: %s',
    (gitPath) => {
      const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
      try {
        const workspace = path.join(root, 'workspace');
        const home = path.join(root, 'home');
        const gitdir = path.join(root, gitPath);
        mkdirSync(workspace);
        mkdirSync(home);
        mkdirSync(gitdir, { recursive: true });
        writeFileSync(path.join(workspace, '.git'), `gitdir: ${gitdir}\n`);
        installEnabledCodexHooks(workspace);
        writeFileSync(
          path.join(home, 'config.toml'),
          `[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`,
        );
        expect(checkCodexHooks(workspace, home).detail).toMatch(
          /hook.*approval/i,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('follows the linked-worktree recovery procedure through the CLI', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    const original = process.cwd();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const main = path.join(root, 'main');
      const checkout = path.join(root, 'checkout');
      const home = path.join(root, 'home');
      const gitdir = path.join(main, '.git', 'worktrees', 'w');
      mkdirSync(gitdir, { recursive: true });
      mkdirSync(checkout);
      mkdirSync(home);
      writeFileSync(path.join(main, '.git', 'HEAD'), 'ref: refs/heads/main');
      writeFileSync(path.join(checkout, '.git'), `gitdir: ${gitdir}\n`);
      writeFileSync(path.join(gitdir, 'gitdir'), path.join(checkout, '.git'));
      writeFileSync(path.join(gitdir, 'commondir'), '../..');
      process.chdir(main);
      await initCommand.parseAsync(['--host', 'codex', '--enable-only'], {
        from: 'user',
      });
      mkdirSync(path.join(checkout, '.codex'));
      process.chdir(checkout);
      await initCommand.parseAsync(['--enable-only'], { from: 'user' });
      expect(readLocalState(checkout).enabled).toBe(true);
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(main)}]\ntrust_level = "trusted"\n`,
      );
      expect(checkCodexHooks(checkout, home, undefined, true).detail).toMatch(
        /main checkout.*approval/i,
      );
    } finally {
      process.chdir(original);
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('skips an unrelated malformed Codex hook file without setup evidence', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      mkdirSync(path.join(root, '.codex'));
      writeFileSync(path.join(root, '.codex', 'hooks.json'), '{broken');
      expect(checkCodexHooks(root, path.join(root, 'home')).status).toBe(
        'skip',
      );
      expect(
        checkCodexHooks(root, path.join(root, 'home'), undefined, true).status,
      ).toBe('fail');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('checks the linked worktree layer and local opt-in before claiming hooks work', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      const main = path.join(root, 'main');
      const workspace = path.join(root, 'checkout');
      const home = path.join(root, 'home');
      const gitdir = path.join(main, '.git', 'worktrees', 'w');
      mkdirSync(gitdir, { recursive: true });
      mkdirSync(workspace);
      mkdirSync(home);
      writeFileSync(path.join(main, '.git', 'HEAD'), 'ref: refs/heads/main');
      installCodexHooks(main);
      writeFileSync(path.join(workspace, '.git'), `gitdir: ${gitdir}\n`);
      writeFileSync(path.join(gitdir, 'gitdir'), path.join(workspace, '.git'));
      writeFileSync(path.join(gitdir, 'commondir'), '../..');
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(main)}]\ntrust_level = "trusted"\n`,
      );
      expect(checkCodexHooks(workspace, home, undefined, true).detail).toMatch(
        /worktree.*\.codex/i,
      );
      mkdirSync(path.join(workspace, '.codex'));
      expect(checkCodexHooks(workspace, home, undefined, true).detail).toMatch(
        /enable/i,
      );
      mkdirSync(path.join(workspace, '.claude'));
      writeFileSync(
        path.join(workspace, '.claude', 'agentmonitors.local.md'),
        '---\nenabled: true\n---\n',
      );
      expect(checkCodexHooks(workspace, home, undefined, true).detail).toMatch(
        /main checkout.*approval/i,
      );
      writeFileSync(
        path.join(workspace, '.codex', 'config.toml'),
        '[features]\nhooks = false\n',
      );
      expect(checkCodexHooks(workspace, home, undefined, true).detail).toMatch(
        /feature is disabled/i,
      );
      rmSync(path.join(workspace, '.codex', 'config.toml'));
      rmSync(path.join(workspace, '.codex'), { recursive: true });
      symlinkSync(home, path.join(workspace, '.codex'));
      expect(checkCodexHooks(workspace, home, undefined, true).detail).toMatch(
        /worktree.*Codex home/i,
      );
      rmSync(path.join(workspace, '.codex'));
      mkdirSync(path.join(workspace, '.codex'));
      const nested = path.join(workspace, 'nested');
      mkdirSync(nested);
      expect(checkCodexHooks(nested, home, undefined, true).detail).toMatch(
        /nested.*not.*supported/i,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('accepts approvals for equivalent wildcard and ignored prompt matchers', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      installEnabledCodexHooks(workspace);
      const file = path.join(workspace, '.codex', 'hooks.json');
      const hooks = JSON.parse(readFileSync(file, 'utf8'));
      hooks.hooks.PreToolUse[0].matcher = '*';
      hooks.hooks.PreToolUse[0].hooks[0].async = false;
      hooks.hooks.PreToolUse[0].hooks[0].timeout = 600;
      hooks.hooks.PreToolUse[0].hooks[0].additionalContextLimit = 2500;
      hooks.hooks.UserPromptSubmit[0].matcher = 'ignored';
      writeFileSync(file, JSON.stringify(hooks));
      const lines = [
        `[projects.${JSON.stringify(workspace)}]`,
        'trust_level = "trusted"',
      ];
      for (const [event, groups] of Object.entries(hooks.hooks) as [
        string,
        { matcher?: string; hooks: { command: string }[] }[],
      ][]) {
        const label = event.replace(
          /[A-Z]/g,
          (letter, offset: number) =>
            `${offset ? '_' : ''}${letter.toLowerCase()}`,
        );
        const identity = {
          event_name: label,
          hooks: [
            {
              async: false,
              command: groups[0]?.hooks[0]?.command,
              timeout: event === 'SessionEnd' ? 1 : 600,
              type: 'command',
            },
          ],
          ...(event === 'PreToolUse' ? { matcher: '*' } : {}),
        };
        const hash = createHash('sha256')
          .update(JSON.stringify(identity))
          .digest('hex');
        lines.push(
          `[hooks.state.${JSON.stringify(`${file}:${label}:0:0`)}]`,
          `trusted_hash = "sha256:${hash}"`,
        );
      }
      writeFileSync(path.join(home, 'config.toml'), lines.join('\n'));
      expect(checkCodexHooks(workspace, home).status).toBe('pass');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('skips an empty nested git marker and project table without a trust decision', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      const project = path.join(root, 'project');
      const workspace = path.join(project, 'nested');
      const home = path.join(root, 'home');
      mkdirSync(path.join(project, '.git'), { recursive: true });
      writeFileSync(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main');
      mkdirSync(path.join(workspace, '.git'), { recursive: true });
      mkdirSync(home);
      installEnabledCodexHooks(workspace);
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n[projects.${JSON.stringify(workspace)}]\nfoo = "bar"\n`,
      );
      expect(checkCodexHooks(workspace, home).detail).toMatch(
        /hook.*approval/i,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('rejects malformed hooks even when some installed groups are valid', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      const home = path.join(root, 'home');
      mkdirSync(home);
      installCodexHooks(root);
      const file = path.join(root, '.codex', 'hooks.json');
      const config = JSON.parse(readFileSync(file, 'utf8'));
      config.hooks.Stop = [{ hooks: [{ type: 'command' }] }];
      writeFileSync(file, JSON.stringify(config));
      expect(checkCodexHooks(root, home).detail).toMatch(
        /cannot be read|invalid/i,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('reports missing installation when an active Codex session needs it', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      expect(
        checkCodexHooks(root, path.join(root, 'home'), undefined, true),
      ).toMatchObject({
        status: 'fail',
        remediation: expect.stringContaining('init --host codex'),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('does not open a hook file when the workspace hook directory is the Codex home', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      const home = path.join(workspace, '.codex');
      const opened: string[] = [];
      mkdirSync(home);
      writeFileSync(path.join(home, 'hooks.json'), '{}');
      checkCodexHooks(workspace, home, (file) => {
        opened.push(file);
        return readFileSync(file, 'utf8');
      });
      expect(opened).toEqual([]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  it('does not follow a workspace hook file into the Codex home', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(path.join(workspace, '.codex'), { recursive: true });
      mkdirSync(home);
      writeFileSync(path.join(home, 'auth.json'), '{"secret":true}');
      symlinkSync(
        path.join(home, 'auth.json'),
        path.join(workspace, '.codex', 'hooks.json'),
      );
      const opened: string[] = [];
      checkCodexHooks(workspace, home, (file) => {
        opened.push(file);
        return readFileSync(file, 'utf8');
      });
      expect(opened).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('does not follow a config.toml symlink to a credential file', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      installEnabledCodexHooks(workspace);
      writeFileSync(path.join(home, 'auth.json'), '{}');
      symlinkSync(path.join(home, 'auth.json'), path.join(home, 'config.toml'));
      const opened: string[] = [];
      checkCodexHooks(workspace, home, (file) => {
        opened.push(file);
        return readFileSync(file, 'utf8');
      });
      expect(opened).not.toContain(path.join(home, 'config.toml'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('reports missing folder trust and reads no other file in the supplied home', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      installEnabledCodexHooks(workspace);
      writeFileSync(
        path.join(home, 'config.toml'),
        '[features]\nhooks = true\n',
      );
      writeFileSync(path.join(home, 'auth.json'), 'must not be read');
      const opened: string[] = [];
      const result = checkCodexHooks(workspace, home, (file) => {
        opened.push(file);
        return readFileSync(file, 'utf8');
      });
      expect(result.status).toBe('fail');
      expect(result.detail).toMatch(/trust/i);
      expect(
        opened.filter((file) => file.startsWith(`${home}${path.sep}`)),
      ).toEqual([path.join(home, 'config.toml')]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('detects explicitly disabled hooks even when the workspace is trusted', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      installEnabledCodexHooks(workspace);
      writeFileSync(
        path.join(home, 'config.toml'),
        `[features]\nhooks = false\n[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`,
      );
      expect(checkCodexHooks(workspace, home).detail).toMatch(/disabled/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('reports unapproved individual hooks even after folder trust is recorded', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      installEnabledCodexHooks(workspace);
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`,
      );
      const result = checkCodexHooks(workspace, home);
      expect(result).toMatchObject({
        status: 'fail',
        detail: expect.stringMatching(/hook.*trust|hook.*approv/i),
      });
      expect(result.detail).toContain(path.join(home, 'config.toml'));
      expect(result.detail).toMatch(/profile.*(?:supply|override)/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('uses the nearest project root trust when a nested workspace has no decision', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    try {
      const project = path.join(root, 'project');
      const workspace = path.join(project, 'nested');
      const home = path.join(root, 'home');
      mkdirSync(path.join(project, '.git'), { recursive: true });
      writeFileSync(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main');
      mkdirSync(workspace);
      mkdirSync(home);
      installEnabledCodexHooks(workspace);
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`,
      );
      expect(checkCodexHooks(workspace, home).detail).toMatch(
        /hook.*approval/i,
      );
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n[projects.${JSON.stringify(workspace)}]\ntrust_level = "untrusted"\n`,
      );
      expect(checkCodexHooks(workspace, home).detail).toMatch(/folder trust/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('recognizes verified linked-worktree repository trust and abstains on broken metadata', () => {
    const base = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    const root = path.join(base, 'alias');
    try {
      mkdirSync(path.join(base, 'real'));
      symlinkSync(path.join(base, 'real'), root);
      const project = path.join(root, 'project');
      const workspace = path.join(root, 'checkout');
      const home = path.join(root, 'home');
      const gitdir = path.join(project, '.git', 'worktrees', 'fixture');
      mkdirSync(gitdir, { recursive: true });
      mkdirSync(workspace);
      mkdirSync(home);
      writeFileSync(
        path.join(project, '.git', 'HEAD'),
        'ref: refs/heads/main\n',
      );
      installCodexHooks(project);
      writeFileSync(path.join(workspace, '.git'), `gitdir: ${gitdir}\n`);
      writeFileSync(path.join(gitdir, 'gitdir'), path.join(workspace, '.git'));
      writeFileSync(path.join(gitdir, 'commondir'), '../..');
      mkdirSync(path.join(workspace, '.codex'));
      mkdirSync(path.join(workspace, '.claude'));
      writeFileSync(
        path.join(workspace, '.claude', 'agentmonitors.local.md'),
        '---\nenabled: true\n---\n',
      );
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`,
      );
      expect(checkCodexHooks(workspace, home).detail).toMatch(
        /main checkout.*hook.*approval/i,
      );
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n[projects.${JSON.stringify(realpathSync(project))}]\ntrust_level = "untrusted"\n`,
      );
      expect(checkCodexHooks(workspace, home).detail).toMatch(/folder trust/i);
      writeFileSync(
        path.join(home, 'config.toml'),
        `[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`,
      );
      writeFileSync(
        path.join(gitdir, 'gitdir'),
        path.join(root, 'other', '.git'),
      );
      expect(checkCodexHooks(workspace, home).status).toBe('skip');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
  it('accepts the pinned normalized hashes and detects a modified approval', () => {
    const base = mkdtempSync(path.join(tmpdir(), 'codex-trust-'));
    const root = path.join(base, 'alias');
    try {
      mkdirSync(path.join(base, 'real'));
      symlinkSync(path.join(base, 'real'), root);
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      mkdirSync(path.join(workspace, 'local-config'));
      symlinkSync(
        path.join(workspace, 'local-config'),
        path.join(workspace, '.codex'),
      );
      installEnabledCodexHooks(workspace);
      const hashes: Record<string, string> = {
        session_start:
          '2f9e55fe80a141496e768da29f7a904ae03dcc5fd23ce693d96259b418c40c88',
        user_prompt_submit:
          '5a87574879215d2044f9d157ebe87795b3fde3fa0734c18d99b5dcffe1b4b58b',
        pre_tool_use:
          '5845c06092bbf8c296ce0ca146692a7c220ae29a55d67c22fbefdbd528c83b98',
        post_tool_use:
          '965ce80ad34ffb2fed60c1517f6c11321f1aa12cff48412f3f8ef637244b07bf',
        pre_compact:
          '28b4e9d3192ed1a8172a6fae23019e44adc15b066ca9e9050d22d81e98ebdb49',
        post_compact:
          'fe8377a21b3e89f69671f8d78a596c5633e8be0daae8ae3d0812c2e5d2087f58',
        session_end:
          'd398ba2b2828df749382b2f1b3663e6b3a71290e1273cc02f0bfc6870d205888',
      };
      const config = [
        `[projects.${JSON.stringify(workspace)}]`,
        'trust_level = "trusted"',
        ...Object.entries(hashes).flatMap(([event, hash]) => [
          `[hooks.state.${JSON.stringify(`${workspace}/.codex/hooks.json:${event}:0:0`)}]`,
          `trusted_hash = "sha256:${hash}"`,
        ]),
      ].join('\n');
      const file = path.join(home, 'config.toml');
      writeFileSync(file, config);
      rmSync(path.join(workspace, '.claude', 'agentmonitors.local.md'));
      expect(checkCodexHooks(workspace, home)).toMatchObject({
        status: 'fail',
        remediation: expect.stringContaining('init --enable-only'),
      });
      installEnabledCodexHooks(workspace);
      expect(checkCodexHooks(workspace, home).status).toBe('pass');
      const checkout = path.join(root, 'checkout');
      const gitdir = path.join(workspace, '.git', 'worktrees', 'test');
      mkdirSync(gitdir, { recursive: true });
      mkdirSync(checkout);
      writeFileSync(
        path.join(workspace, '.git', 'HEAD'),
        'ref: refs/heads/main',
      );
      writeFileSync(path.join(checkout, '.git'), `gitdir: ${gitdir}\n`);
      writeFileSync(path.join(gitdir, 'gitdir'), path.join(checkout, '.git'));
      writeFileSync(path.join(gitdir, 'commondir'), '../..');
      mkdirSync(path.join(checkout, '.codex'));
      mkdirSync(path.join(checkout, '.claude'));
      writeFileSync(
        path.join(checkout, '.claude', 'agentmonitors.local.md'),
        '---\nenabled: true\n---\n',
      );
      writeFileSync(path.join(checkout, '.codex', 'hooks.json'), '{invalid');
      expect(checkCodexHooks(checkout, home)).toMatchObject({
        status: 'pass',
        detail: expect.stringContaining(workspace),
      });
      writeFileSync(
        file,
        config.replace(
          '2f9e55fe80a141496e768da29f7a904ae03dcc5fd23ce693d96259b418c40c88',
          'bad',
        ),
      );
      expect(checkCodexHooks(workspace, home).status).toBe('fail');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
