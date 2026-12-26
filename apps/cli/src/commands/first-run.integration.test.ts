/**
 * The first-run path of the built CLI: what a new project is warned about and
 * told to do next. No daemon is started here.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';

const CLI = path.resolve(import.meta.dirname, '../../dist/index.cjs');
const PLACEHOLDER = 'path/to/watch/**';

function project() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'first-run-')));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const cwd = path.join(root, 'project');
  mkdirSync(cwd);
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    CODEX_HOME: path.join(root, 'codex-home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    AGENTMONITORS_DB: path.join(root, 'test.db'),
  };
  const file = (name: string, content: string) => {
    const target = path.join(cwd, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  return {
    cwd,
    env,
    file,
    read: (name: string) => readFileSync(path.join(cwd, name), 'utf8'),
    run(...args: string[]) {
      return spawnSync(process.execPath, [CLI, ...args], {
        cwd,
        env,
        encoding: 'utf8',
      });
    },
    git(...args: string[]) {
      execFileSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
        { cwd, env, stdio: 'ignore' },
      );
    },
  };
}

interface Checks {
  validate: string[];
  monitorTest: string[];
  monitorTestText: string;
  doctor: string | undefined;
  verdict: string;
}

/** What each authoring check says about the monitor `incoming`. */
function check(p: ReturnType<typeof project>): Checks {
  const validate = p.run('validate', '.claude/monitors', '--format', 'json');
  const test = p.run(
    'monitor',
    'test',
    '.claude/monitors/incoming',
    '--format',
    'json',
  );
  const text = p.run('monitor', 'test', '.claude/monitors/incoming');
  const doctor = p.run('doctor', '--format', 'json');
  const doctorText = p.run('doctor');
  for (const result of [validate, test, text, doctor, doctorText]) {
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }
  const validated = JSON.parse(validate.stdout) as {
    warnings: { id: string; warning: string }[];
  };
  const tested = JSON.parse(test.stdout) as { warnings?: string[] };
  const diagnosed = JSON.parse(doctor.stdout) as {
    checks: { name: string; detail: string }[];
  };
  return {
    validate: validated.warnings.map((w) => w.warning),
    monitorTest: tested.warnings ?? [],
    monitorTestText: text.stderr,
    doctor: diagnosed.checks.find((c) => c.name === 'monitor:incoming')?.detail,
    verdict: doctorText.stdout.trimEnd().split('\n').at(-1) ?? '',
  };
}

function incomingProject(watch: string) {
  const p = project();
  p.git('init', '-b', 'main');
  p.file('src/a.ts', 'one\n');
  p.git('add', 'src');
  p.git('commit', '-m', 'first');
  p.file('untracked/b.ts', 'two\n');
  expect(p.run('init', '--enable-only').status).toBe(0);
  p.file(
    '.claude/monitors/incoming/MONITOR.md',
    `---\nname: Incoming\nwatch:\n  type: incoming-changes\n  ${watch}\n---\nHandle it.\n`,
  );
  return p;
}

function expectWarning(checks: Checks, text: string): void {
  const warning = expect.stringContaining(text) as string;
  expect(checks.validate).toEqual([warning]);
  expect(checks.monitorTest).toEqual([warning]);
  expect(checks.monitorTestText).toContain('Warning: watch.paths');
  expect(checks.doctor).toContain('Warning: watch.paths');
  expect(checks.doctor).toContain(text);
  expect(checks.verdict).toMatch(/may never fire: incoming \(paths /);
}

// Each case spawns the CLI several times.
const SPAWNS = { timeout: 60_000 };

describe('incoming-changes paths that cannot report anything', SPAWNS, () => {
  it('warns about the scaffold placeholder', () => {
    const p = incomingProject(`paths: ['${PLACEHOLDER}']`);
    expectWarning(check(p), 'still the scaffold placeholder');
  });

  it('warns when no tracked file matches, even if an untracked one does', () => {
    const p = incomingProject("paths: ['untracked/**']");
    expectWarning(check(p), 'match no tracked file');
  });

  it.each([
    ["paths: ['src/**']", 'a directory glob'],
    ["paths: ['a.ts']\n  cwd: src", 'a path relative to watch.cwd'],
    ["paths: [':/src']\n  cwd: untracked", 'a repository-root pathspec'],
  ])('stays quiet for %s (%s)', (watch) => {
    const checks = check(incomingProject(watch));
    expect(checks.validate).toEqual([]);
    expect(checks.monitorTest).toEqual([]);
    expect(checks.monitorTestText).toBe('');
    expect(checks.doctor).not.toContain('Warning:');
  });

  it('says which directory the zero-match check assumed', () => {
    const p = incomingProject("paths: ['untracked/**']");
    expectWarning(check(p), 'assumed the project root');
  });

  it('keeps the warning in JSON when the observation fails', () => {
    const p = incomingProject(`paths: ['${PLACEHOLDER}']\n  branch: nope`);

    const result = p.run(
      'monitor',
      'test',
      '.claude/monitors/incoming',
      '--format',
      'json',
    );

    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: expect.stringContaining('Observation failed') as string,
      warnings: [
        expect.stringContaining('still the scaffold placeholder') as string,
      ],
    });
  });

  it('skips the match check for a user-level monitor, as validate does', () => {
    const p = incomingProject("paths: ['src/**']");
    // A dotfiles repository at $HOME must not be taken for the project.
    const home = path.join(path.dirname(p.cwd), 'home');
    const monitor = path.join(home, '.claude/monitors/user');
    mkdirSync(monitor, { recursive: true });
    writeFileSync(
      path.join(monitor, 'MONITOR.md'),
      p.read('.claude/monitors/incoming/MONITOR.md'),
    );
    p.git('-C', home, 'init', '-b', 'main');
    p.git('-C', home, 'commit', '--allow-empty', '-m', 'dotfiles');

    const validate = p.run('validate', monitor, '--format', 'json');
    const test = p.run('monitor', 'test', monitor, '--format', 'json');

    expect(validate.status, validate.stderr).toBe(0);
    expect(JSON.parse(validate.stdout)).toMatchObject({ warnings: [] });
    expect(test.status, test.stdout + test.stderr).toBe(0);
    expect(test.stdout).not.toContain('match no tracked file');
  });

  it('counts files tracked only on the watched branch', () => {
    const p = incomingProject("paths: ['docs/**']\n  branch: feature");
    p.git('checkout', '-b', 'feature');
    p.file('docs/spec.md', 'spec\n');
    p.git('add', 'docs');
    p.git('commit', '-m', 'docs');
    p.git('checkout', 'main');
    expect(existsSync(path.join(p.cwd, 'docs'))).toBe(false);

    expect(check(p).validate).toEqual([]);
  });
});

describe('init next steps', SPAWNS, () => {
  const RECIPE = 'agent-integration#check-your-setup-without-codex';

  it('numbers the Codex steps and ignores the hooks file it created', () => {
    const p = project();

    const result = p.run('init', '--host', 'codex');

    expect(result.status, result.stderr).toBe(0);
    const steps = result.stdout.slice(
      result.stdout.indexOf('Next steps for Codex'),
    );
    expect(steps).toMatch(
      /1\. .*folder-trust prompt[\s\S]*2\. .*`\/hooks`.*approve[\s\S]*3\. .*agentmonitors doctor[\s\S]*4\. /,
    );
    expect(steps).toContain(RECIPE);
    expect(p.read('.gitignore').split('\n')).toContain('.codex/hooks.json');
    expect(result.stdout).not.toContain('Warning:');

    const again = p.run('init', '--host', 'codex');
    expect(again.stdout).toContain('nothing to change');
    expect(again.stdout).toContain('Next steps for Codex');
    expect(again.stdout).not.toContain('Warning:');
  });

  it('warns, without ignoring it, about a hooks file that already existed', () => {
    const p = project();
    p.file('.codex/hooks.json', '{"hooks":{}}\n');

    const result = p.run('init', '--host', 'codex');

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Warning: .codex/hooks.json holds this machine's Node and CLI paths.",
    );
    expect(p.read('.gitignore')).not.toContain('.codex');
  });

  const WARNING = 'Warning: .codex/hooks.json holds';

  it('keeps a `!` rule that un-ignores the hooks file, and warns', () => {
    const p = project();
    p.git('init', '-b', 'main');
    p.file('.gitignore', '.codex/*\n!.codex/hooks.json');

    const result = p.run('init', '--host', 'codex');

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(WARNING);
    expect(p.read('.gitignore').split('\n')).not.toContain('.codex/hooks.json');
  });

  it.each([
    ['.gitignore', '.codex/\n'],
    ['.git/info/exclude', '.codex/hooks.json\n'],
  ])(
    'adds nothing and stays quiet when %s already ignores it',
    (name, rule) => {
      const p = project();
      p.git('init', '-b', 'main');
      p.file(name, rule);

      for (const result of [
        p.run('init', '--host', 'codex'),
        p.run('init', '--host', 'codex'),
      ]) {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).not.toContain('Warning:');
      }
      const lines = p.read('.gitignore').split('\n');
      expect(lines).not.toContain('.codex/hooks.json');
    },
  );

  it('warns about a tracked hooks file even when a rule lists it', () => {
    const p = project();
    p.git('init', '-b', 'main');
    p.file('.codex/hooks.json', '{"hooks":{}}\n');
    p.git('add', '.codex');
    p.file('.gitignore', '.codex/hooks.json\n');

    const result = p.run('init', '--host', 'codex');

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(WARNING);
  });

  it('mentions --host codex from bare init, including a re-run', () => {
    const p = project();

    for (const result of [p.run('init'), p.run('init')]) {
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('agentmonitors init --host codex');
    }
    expect(p.read('.gitignore')).not.toContain('.codex');
  });
});

describe('the package README quick start', SPAWNS, () => {
  it('leaves validate and doctor without warnings about the example monitor', () => {
    const p = project();
    const readme = readFileSync(
      path.resolve(import.meta.dirname, '../../README.md'),
      'utf8',
    );
    const [setup] = /```sh\n([\s\S]*?)```/.exec(readme)?.slice(1) ?? [];
    const [monitor] = /```markdown\n([\s\S]*?)```/.exec(readme)?.slice(1) ?? [];
    if (!setup || !monitor) throw new Error('README quick start not found');

    // Run the README's own commands; the global install is this build.
    const script = setup.replace(/^npm install .*$/m, '');
    const shell = spawnSync(
      'sh',
      [
        '-ec',
        `agentmonitors() { "${process.execPath}" "${CLI}" "$@"; }\n${script}`,
      ],
      { cwd: p.cwd, env: p.env, encoding: 'utf8' },
    );
    expect(shell.status, shell.stderr).toBe(0);
    p.file('.claude/monitors/config-watch/MONITOR.md', monitor);

    const validate = p.run('validate', '--format', 'json');
    const doctor = p.run('doctor', '--format', 'json');

    expect(JSON.parse(validate.stdout)).toMatchObject({
      valid: 1,
      invalid: 0,
      warnings: [],
    });
    const { checks } = JSON.parse(doctor.stdout) as {
      checks: { name: string; detail: string }[];
    };
    const example = checks.find((c) => c.name === 'monitor:config-watch');
    expect(example?.detail).toBeDefined();
    expect(example?.detail).not.toContain('Warning:');
  });
});
