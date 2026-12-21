/** Exercise the built CLI's persisted commands under the host's shell and PATH. */
import { doctorTestEnv } from './doctor-environment.test-support.js';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkCodexHooks } from './codex-hook-check.js';

/** Resolve an optional host shell without allowing the hook's PATH to choose it. */
function findShell(name: string): string | undefined {
  if (name === 'sh') return '/bin/sh';
  for (const directory of [
    ...(process.env.PATH ?? '').split(path.delimiter),
    '/bin',
    '/usr/bin',
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ]) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* try the next directory */
    }
  }
  return undefined;
}

describe('built Codex hook commands', () => {
  it('renders malformed hook JSON as a skip with a fix in text and JSON doctor reports', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-invalid-doctor-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(path.join(workspace, '.codex'), { recursive: true });
      mkdirSync(home);
      const file = path.join(workspace, '.codex', 'hooks.json');
      const fragment = 'S3CR3T';
      writeFileSync(file, `${fragment}\u001b`);
      const cli = path.resolve('dist/index.cjs');
      const env = { ...process.env, HOME: home };
      expect(env['CODEX_HOME']).toBeUndefined();
      const run = (format: string) =>
        spawnSync(
          process.execPath,
          [cli, 'doctor', '--workspace', workspace, '--format', format],
          {
            cwd: workspace,
            env: doctorTestEnv(env, ['doctor']),
            encoding: 'utf8',
          },
        );
      const json = run('json');
      expect(json.stdout).not.toContain(fragment);
      expect(json.stdout).not.toContain('\u001b');
      expect(json.stdout).not.toContain('\\u001b');
      expect(json.stderr).not.toContain(fragment);
      expect(json.stderr).not.toContain('\u001b');
      const report = JSON.parse(json.stdout) as {
        checks: {
          name: string;
          status: string;
          detail: string;
          remediation: string | null;
        }[];
        summary: Record<string, number>;
      };
      expect(
        report.checks.find((check) => check.name === 'codex-workspace-hooks'),
      ).toMatchObject({
        status: 'skip',
        detail: expect.stringContaining(
          `Fix the JSON in ${file}, then run agentmonitors doctor.`,
        ),
        remediation: null,
      });
      expect(Object.keys(report.summary).sort()).toEqual([
        'failed',
        'idle',
        'passed',
        'skipped',
      ]);
      const text = run('text');
      expect(text.stdout).not.toContain(fragment);
      expect(text.stdout).not.toContain('\u001b');
      expect(text.stderr).not.toContain(fragment);
      expect(text.stderr).not.toContain('\u001b');
      expect(text.stdout).toContain('○ codex-workspace-hooks:');
      expect(text.stdout).toContain(`Fix the JSON in ${file}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('refuses a manifest-less bundle before writing and doctor diagnoses its marked entry', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-no-manifest-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      const pkg = path.join(root, 'bundle');
      mkdirSync(workspace);
      mkdirSync(home);
      mkdirSync(path.join(pkg, 'dist'), { recursive: true });
      copyFileSync(
        path.resolve('dist/index.cjs'),
        path.join(pkg, 'dist', 'index.cjs'),
      );
      symlinkSync(path.resolve('node_modules'), path.join(pkg, 'node_modules'));
      const cli = path.join(pkg, 'dist', 'index.cjs');
      const env = { ...process.env, HOME: home };
      expect(env['CODEX_HOME']).toBeUndefined();
      const init = spawnSync(
        process.execPath,
        [cli, 'init', '--host', 'codex', '--enable-only'],
        { cwd: workspace, env, encoding: 'utf8' },
      );
      expect(init.status).not.toBe(0);
      expect(init.stderr).toMatch(/package|manifest/i);
      expect(existsSync(path.join(workspace, '.codex'))).toBe(false);
      expect(existsSync(path.join(workspace, '.claude'))).toBe(false);
      expect(existsSync(path.join(workspace, '.gitignore'))).toBe(false);
      mkdirSync(path.join(workspace, '.codex'));
      const command = `'${realpathSync(process.execPath)}' '${realpathSync(cli)}' hook deliver --host codex # agentmonitors:codex-hook:v1`;
      writeFileSync(
        path.join(workspace, '.codex', 'hooks.json'),
        JSON.stringify({
          hooks: {
            UserPromptSubmit: [{ hooks: [{ type: 'command', command }] }],
          },
        }),
      );
      const doctor = spawnSync(
        process.execPath,
        [cli, 'doctor', '--workspace', workspace, '--format', 'json'],
        {
          cwd: workspace,
          env: doctorTestEnv(env, ['doctor']),
          encoding: 'utf8',
        },
      );
      const report = JSON.parse(doctor.stdout) as {
        checks: { name: string; status: string; detail: string }[];
      };
      expect(
        report.checks.find((check) => check.name === 'codex-workspace-hooks'),
      ).toMatchObject({
        status: 'fail',
        detail: expect.stringMatching(/does not belong/i),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('recognizes hooks installed by the same below-floor built CLI in doctor', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-self-doctor-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      const codexHome = path.join(home, '.codex');
      const pkg = path.join(root, 'cli');
      mkdirSync(workspace);
      mkdirSync(codexHome, { recursive: true });
      mkdirSync(path.join(pkg, 'dist'), { recursive: true });
      copyFileSync(
        path.resolve('dist/index.cjs'),
        path.join(pkg, 'dist', 'index.cjs'),
      );
      symlinkSync(path.resolve('node_modules'), path.join(pkg, 'node_modules'));
      writeFileSync(
        path.join(pkg, 'package.json'),
        JSON.stringify({ name: '@agentmonitors/cli', version: '0.13.1' }),
      );
      const cli = path.join(pkg, 'dist', 'index.cjs');
      const env = { ...process.env, HOME: home };
      expect(env['CODEX_HOME']).toBeUndefined();
      const init = spawnSync(
        process.execPath,
        [cli, 'init', '--host', 'codex', '--enable-only'],
        { cwd: workspace, env, encoding: 'utf8' },
      );
      expect(init.status, init.stderr).toBe(0);
      const file = path.join(workspace, '.codex', 'hooks.json');
      const hooks = JSON.parse(readFileSync(file, 'utf8')).hooks as Record<
        string,
        { hooks: { command: string }[] }[]
      >;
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
          `[hooks.state.${JSON.stringify(`${file}:${label}:0:0`)}]`,
          `trusted_hash = "sha256:${hash}"`,
        ];
      });
      writeFileSync(
        path.join(codexHome, 'config.toml'),
        [
          `[projects.${JSON.stringify(workspace)}]`,
          'trust_level = "trusted"',
          ...states,
        ].join('\n'),
      );
      const doctor = spawnSync(
        process.execPath,
        [cli, 'doctor', '--workspace', workspace, '--format', 'json'],
        {
          cwd: workspace,
          env: doctorTestEnv(env, ['doctor']),
          encoding: 'utf8',
        },
      );
      const report = JSON.parse(doctor.stdout) as {
        checks: { name: string; status: string; detail: string }[];
      };
      expect(
        report.checks.find((check) => check.name === 'codex-workspace-hooks'),
      ).toMatchObject({ status: 'pass' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.skipIf(!findShell('zsh'))(
    'runs the literal hook when a login profile replaces PATH',
    () => {
      const shell = findShell('zsh');
      if (!shell) throw new Error('Missing zsh');
      const root = mkdtempSync(path.join(tmpdir(), 'codex-profile-path-'));
      try {
        const workspace = path.join(root, 'workspace');
        const shellHome = path.join(root, 'shell-home');
        const fake = path.join(root, 'fake');
        mkdirSync(workspace);
        mkdirSync(shellHome);
        mkdirSync(fake);
        writeFileSync(
          path.join(shellHome, '.zprofile'),
          'export PATH=/usr/bin:/bin\n',
        );
        writeFileSync(path.join(fake, 'agentmonitors'), '#!/bin/sh\nexit 65\n');
        chmodSync(path.join(fake, 'agentmonitors'), 0o700);
        const cli = realpathSync(path.resolve('dist/index.cjs'));
        const init = spawnSync(
          process.execPath,
          [cli, 'init', '--host', 'codex', '--enable-only'],
          { cwd: workspace, encoding: 'utf8' },
        );
        expect(init.status, init.stderr).toBe(0);
        const config = JSON.parse(
          readFileSync(path.join(workspace, '.codex', 'hooks.json'), 'utf8'),
        );
        const command = config.hooks.PreCompact[0].hooks[0].command as string;
        const trace = path.join(root, 'trace.json');
        const preload = path.join(root, 'trace.mjs');
        writeFileSync(
          preload,
          "import fs from 'node:fs'; import net from 'node:net'; fs.writeFileSync(process.env.HOOK_TRACE, JSON.stringify({args: process.argv.slice(1), path: process.env.PATH, guard: String(net.Server.prototype.listen).includes('check(')}));\n",
        );
        const inheritedOptions = process.env.NODE_OPTIONS ?? '';
        expect(inheritedOptions).toContain('socket-preload.mjs');
        const env = {
          ...process.env,
          HOME: shellHome,
          ZDOTDIR: shellHome,
          XDG_CONFIG_HOME: shellHome,
          ENV: undefined,
          BASH_ENV: undefined,
          PATH: fake,
          HOOK_TRACE: trace,
          NODE_OPTIONS: `${inheritedOptions} --import=${pathToFileURL(preload).href}`,
        };
        const result = spawnSync(shell, ['-lc', command], {
          cwd: workspace,
          env,
          input: '{}',
          encoding: 'utf8',
        });
        expect(result.status, result.stderr).toBe(0);
        const observed = JSON.parse(readFileSync(trace, 'utf8'));
        expect(observed.path).toBe('/usr/bin:/bin');
        expect(observed.args).toEqual([
          cli,
          'hook',
          'pre-compact',
          '--host',
          'codex',
        ]);
        expect(observed.guard).toBe(true);
        const lookup = spawnSync(shell, ['-lc', 'command -v agentmonitors'], {
          cwd: workspace,
          env,
          encoding: 'utf8',
        });
        expect(lookup.stdout.trim()).not.toBe(path.join(fake, 'agentmonitors'));
        console.info(
          JSON.stringify({
            shell: 'zsh',
            profile: 'fixed PATH',
            path: observed.path,
            commandV: lookup.stdout.trim(),
          }),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('diagnoses an uninstalled CLI and rebinds its hooks in place', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-uninstall-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      mkdirSync(workspace);
      mkdirSync(home);
      const install = (name: string): string => {
        const pkg = path.join(
          root,
          name,
          'lib',
          'node_modules',
          '@agentmonitors',
          'cli',
        );
        mkdirSync(path.join(pkg, 'dist'), { recursive: true });
        copyFileSync(
          path.resolve('dist/index.cjs'),
          path.join(pkg, 'dist', 'index.cjs'),
        );
        writeFileSync(
          path.join(pkg, 'package.json'),
          JSON.stringify({ name: '@agentmonitors/cli', version: '0.14.0' }),
        );
        symlinkSync(
          path.resolve('node_modules'),
          path.join(pkg, 'node_modules'),
        );
        return path.join(pkg, 'dist', 'index.cjs');
      };
      const oldEntry = install('old');
      const nextEntry = install('new');
      const invoke = (cli: string) =>
        spawnSync(
          process.execPath,
          [cli, 'init', '--host', 'codex', '--enable-only'],
          { cwd: workspace, encoding: 'utf8' },
        );
      const first = invoke(oldEntry);
      expect(first.status, first.stderr).toBe(0);
      const file = path.join(workspace, '.codex', 'hooks.json');
      const before = JSON.parse(readFileSync(file, 'utf8')).hooks;
      rmSync(path.join(root, 'old'), { recursive: true, force: true });
      const diagnosis = checkCodexHooks(workspace, home);
      expect(diagnosis.status).toBe('fail');
      expect(diagnosis.detail).toMatch(/entry.*missing/i);
      const second = invoke(nextEntry);
      expect(second.status, second.stderr).toBe(0);
      const after = JSON.parse(readFileSync(file, 'utf8')).hooks;
      expect(Object.keys(after)).toEqual(Object.keys(before));
      for (const event of Object.keys(before)) {
        expect(after[event]).toHaveLength(before[event].length);
        expect(after[event][0].hooks).toHaveLength(1);
        expect(after[event][0].hooks[0].command).toContain(nextEntry);
        expect(after[event][0].hooks[0].command).not.toContain(oldEntry);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  for (const shell of ['sh', 'bash', 'zsh', 'fish']) {
    const shellPath = findShell(shell);
    it.skipIf(!shellPath)(
      `${shell} ignores the AgentMon ownership comment`,
      () => {
        if (!shellPath) throw new Error(`Missing shell ${shell}`);
        const root = mkdtempSync(path.join(tmpdir(), 'hook-comment-'));
        try {
          const result = spawnSync(
            shellPath,
            ['-lc', "printf '%s' marker-ok # agentmonitors:codex-hook:v1"],
            {
              encoding: 'utf8',
              env: {
                ...process.env,
                HOME: root,
                ZDOTDIR: root,
                XDG_CONFIG_HOME: root,
                ENV: undefined,
                BASH_ENV: undefined,
              },
            },
          );
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toBe('marker-ok');
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    );
  }
  it('refuses an entry under the selected Codex home before workspace writes', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'home-boundary-'));
    try {
      const workspace = path.join(root, 'workspace');
      const home = path.join(root, 'home');
      const pkg = path.join(
        home,
        '.codex',
        'npm',
        'lib',
        'node_modules',
        '@agentmonitors',
        'cli',
      );
      mkdirSync(workspace);
      mkdirSync(path.join(pkg, 'dist'), { recursive: true });
      copyFileSync(
        path.resolve('dist/index.cjs'),
        path.join(pkg, 'dist', 'index.cjs'),
      );
      symlinkSync(path.resolve('node_modules'), path.join(pkg, 'node_modules'));
      const result = spawnSync(
        process.execPath,
        [
          path.join(pkg, 'dist', 'index.cjs'),
          'init',
          '--host',
          'codex',
          '--enable-only',
        ],
        {
          cwd: workspace,
          encoding: 'utf8',
          env: { ...process.env, HOME: home },
        },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/inside the Codex home/i);
      expect(existsSync(path.join(workspace, '.codex'))).toBe(false);
      expect(existsSync(path.join(workspace, '.claude'))).toBe(false);
      expect(existsSync(path.join(workspace, '.gitignore'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('refuses an entry path containing backslashes before workspace writes', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'backslash-'));
    try {
      const workspace = path.join(root, 'workspace');
      const pkg = path.join(root, 'cli\\\\dir');
      mkdirSync(workspace);
      mkdirSync(path.join(pkg, 'dist'), { recursive: true });
      copyFileSync(
        path.resolve('dist/index.cjs'),
        path.join(pkg, 'dist', 'index.cjs'),
      );
      const launcher = path.join(root, 'launcher.cjs');
      writeFileSync(
        launcher,
        `require(${JSON.stringify(path.join(pkg, 'dist', 'index.cjs'))});\n`,
      );
      const result = spawnSync(
        process.execPath,
        [launcher, 'init', '--host', 'codex', '--enable-only'],
        {
          cwd: workspace,
          encoding: 'utf8',
          env: { ...process.env, NODE_PATH: path.resolve('node_modules') },
        },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/backslash.*not portable across shells/i);
      expect(existsSync(path.join(workspace, '.codex'))).toBe(false);
      expect(existsSync(path.join(workspace, '.claude'))).toBe(false);
      expect(existsSync(path.join(workspace, '.gitignore'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([
    '_npx/abc123',
    'dlx/abc123/123-456',
    'xfs-abc123/dlx-123',
    '.bunx-501/pkg',
    'bunx-501-pkg',
  ])('refuses runner entry %s before writing the workspace', (cache) => {
    const root = mkdtempSync(path.join(tmpdir(), 'hook-cache-'));
    try {
      const workspace = path.join(root, 'workspace');
      const pkg = path.join(
        root,
        cache,
        'node_modules',
        '@agentmonitors',
        'cli',
      );
      mkdirSync(workspace);
      mkdirSync(path.join(pkg, 'dist'), { recursive: true });
      copyFileSync(
        path.resolve('dist/index.cjs'),
        path.join(pkg, 'dist', 'index.cjs'),
      );
      symlinkSync(path.resolve('node_modules'), path.join(pkg, 'node_modules'));
      const result = spawnSync(
        process.execPath,
        [
          path.join(pkg, 'dist', 'index.cjs'),
          'init',
          '--host',
          'codex',
          '--enable-only',
        ],
        { cwd: workspace, encoding: 'utf8' },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/cache.*clear|clear.*cache/i);
      expect(existsSync(path.join(workspace, '.codex'))).toBe(false);
      expect(existsSync(path.join(workspace, '.claude'))).toBe(false);
      expect(existsSync(path.join(workspace, '.gitignore'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('records the resolved CLI entry rather than the launcher entry', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'hook-launcher-'));
    try {
      const launcher = path.resolve('../agentmonitors/bin/agentmonitors.cjs');
      const cli = realpathSync(path.resolve('dist/index.cjs'));
      const result = spawnSync(
        process.execPath,
        [launcher, 'init', '--host', 'codex', '--enable-only'],
        { cwd: workspace, encoding: 'utf8' },
      );
      expect(result.status, result.stderr).toBe(0);
      const config = JSON.parse(
        readFileSync(path.join(workspace, '.codex', 'hooks.json'), 'utf8'),
      );
      const command = config.hooks.SessionStart[0].hooks[0].command as string;
      expect(command).toContain(cli);
      expect(command).not.toContain(launcher);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  const HOOK_SHELL_CASE_TIMEOUT_MS = 20_000;
  const actions: Record<string, string> = {
    SessionStart: 'session-start',
    UserPromptSubmit: 'deliver',
    PreToolUse: 'deliver',
    PostToolUse: 'deliver',
    PreCompact: 'pre-compact',
    PostCompact: 'post-compact',
    SessionEnd: 'session-end',
  };
  const events = Object.keys(actions);
  for (const shell of ['sh', 'bash', 'zsh', 'fish']) {
    const shellPath = findShell(shell);
    it.skipIf(!shellPath).each(events)(
      `executes ${shell} for %s with login observations and non-login PATH controls`,
      (event) => {
        if (!shellPath) throw new Error(`Missing shell ${shell}`);
        const root = mkdtempSync(path.join(tmpdir(), 'hook-uat-'));
        try {
          const workspace = path.join(root, 'workspace');
          const empty = path.join(root, 'empty');
          const stale = path.join(root, 'stale');
          const shellHome = path.join(root, 'shell-home');
          mkdirSync(workspace);
          mkdirSync(empty);
          mkdirSync(stale);
          mkdirSync(shellHome);
          writeFileSync(
            path.join(stale, 'agentmonitors'),
            '#!/bin/sh\ncase " $* " in *" --host codex "*) exit 65;; esac\nexit 0\n',
          );
          chmodSync(path.join(stale, 'agentmonitors'), 0o700);
          expect(
            spawnSync(path.join(stale, 'agentmonitors'), [
              'hook',
              'deliver',
              '--host',
              'codex',
            ]).status,
          ).toBe(65);
          const pkg = path.join(root, "CLI's space");
          mkdirSync(path.join(pkg, 'dist'), { recursive: true });
          copyFileSync(
            path.resolve('dist/index.cjs'),
            path.join(pkg, 'dist', 'index.cjs'),
          );
          writeFileSync(
            path.join(pkg, 'package.json'),
            JSON.stringify({ name: '@agentmonitors/cli', version: '0.14.0' }),
          );
          symlinkSync(
            path.resolve('node_modules'),
            path.join(pkg, 'node_modules'),
          );
          const cli = realpathSync(path.join(pkg, 'dist', 'index.cjs'));
          const init = spawnSync(
            process.execPath,
            [cli, 'init', '--host', 'codex', '--enable-only'],
            { cwd: workspace, encoding: 'utf8' },
          );
          expect(init.status, init.stderr).toBe(0);
          const hooks = JSON.parse(
            readFileSync(path.join(workspace, '.codex', 'hooks.json'), 'utf8'),
          ).hooks;
          const log = path.join(root, 'calls.jsonl');
          const preload = path.join(root, 'capture.mjs');
          // The preload records the actual Node entry and arguments before the CLI handles stdin.
          writeFileSync(
            preload,
            "import fs from 'node:fs'; import net from 'node:net'; fs.appendFileSync(process.env.HOOK_TRACE, JSON.stringify({args: process.argv.slice(1), path: process.env.PATH, options: process.env.NODE_OPTIONS, guard: String(net.Server.prototype.listen).includes('check(')}) + '\\n');\n",
          );
          const inheritedOptions = process.env.NODE_OPTIONS ?? '';
          expect(inheritedOptions).toContain('socket-preload.mjs');
          const observations: {
            mode: string;
            searchPath: string;
            resolution: string;
          }[] = [];
          for (const [mode, searchPath] of [
            ['-lc', empty],
            ['-lc', stale],
            ['-c', empty],
            ['-c', stale],
          ] as const) {
            const command = hooks[event][0].hooks[0].command as string;
            const quotedPath = `'${searchPath.replaceAll("'", "'\\''")}'`;
            const prefix =
              mode === '-c'
                ? shell === 'fish'
                  ? `set -gx PATH ${quotedPath}; `
                  : `PATH=${quotedPath}; export PATH; `
                : '';
            const env = {
              ...process.env,
              PATH: searchPath,
              HOME: shellHome,
              ZDOTDIR: shellHome,
              XDG_CONFIG_HOME: shellHome,
              ENV: undefined,
              BASH_ENV: undefined,
              HOOK_TRACE: log,
              NODE_OPTIONS: `${inheritedOptions} --import=${pathToFileURL(preload).href}`,
            };
            const lookup = spawnSync(
              shellPath,
              [mode, `${prefix}command -v agentmonitors`],
              { cwd: workspace, encoding: 'utf8', env },
            );
            observations.push({
              mode,
              searchPath,
              resolution: lookup.status === 0 ? lookup.stdout.trim() : '',
            });
            const result = spawnSync(shellPath, [mode, `${prefix}${command}`], {
              cwd: workspace,
              input: '{}',
              encoding: 'utf8',
              env,
            });
            expect(result.status, `${event}: ${result.stderr}`).toBe(0);
          }
          const calls = readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map(
              (line) =>
                JSON.parse(line) as {
                  args: string[];
                  path: string;
                  options: string;
                  guard: boolean;
                },
            );
          expect(calls).toHaveLength(4);
          for (const [index, call] of calls.entries()) {
            expect(realpathSync(call.args[0] ?? '')).toBe(cli);
            expect(call.args).toEqual([
              cli,
              'hook',
              actions[event],
              '--host',
              'codex',
            ]);
            expect(call.options).toContain(inheritedOptions);
            expect(call.guard).toBe(true);
            const selected = call.path
              .split(path.delimiter)
              .map((dir) => path.join(dir, 'agentmonitors'))
              .find((file) => {
                try {
                  accessSync(file, constants.X_OK);
                  return true;
                } catch {
                  return false;
                }
              });
            const observation = observations[index];
            if (!observation) throw new Error('Missing shell observation');
            console.info(
              JSON.stringify({
                shell,
                event,
                mode: observation.mode,
                path: call.path,
                commandV: observation.resolution,
              }),
            );
            if (observation.mode === '-c') {
              expect(call.path).toBe(observation.searchPath);
              const expected =
                observation.searchPath === empty
                  ? undefined
                  : path.join(stale, 'agentmonitors');
              expect(selected).toBe(expected);
              expect(observation.resolution || undefined).toBe(expected);
            }
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
      // Each case spawns login and non-login shells and runs the hook in each,
      // which costs about 3.3-4.7 s on GitHub runners: too close to Vitest's 5 s
      // default. This is a budget for that real work, not a looser assertion.
      HOOK_SHELL_CASE_TIMEOUT_MS,
    );
  }
});
