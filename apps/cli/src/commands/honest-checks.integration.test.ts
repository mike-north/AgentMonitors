/**
 * The checking commands of the built CLI must not report success for monitors
 * that cannot work. No daemon is started here.
 */
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { decodeToon } from '../toon-format.js';

const CLI = path.resolve(import.meta.dirname, '../../dist/index.cjs');

const INVALID_CRON = `type: schedule\n  cron: '61 25 * * *'`;
const globs = (pattern: string) =>
  `type: file-fingerprint\n  globs: ['${pattern}']`;

function project({ enabled = true } = {}) {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'honest-checks-')),
  );
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const monitors = path.join(root, '.claude', 'monitors');
  mkdirSync(monitors, { recursive: true });
  if (enabled) {
    writeFileSync(
      path.join(root, '.claude', 'agentmonitors.local.md'),
      '---\nenabled: true\n---\n',
    );
  }
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    AGENTMONITORS_DB: path.join(root, 'test.db'),
  };
  return {
    root,
    home: env.HOME,
    monitors,
    add(id: string, watch: string) {
      const dir = path.join(monitors, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'MONITOR.md'),
        `---\nname: ${id}\nwatch:\n  ${watch}\nurgency: normal\n---\nHandle it.\n`,
      );
      return dir;
    },
    run(...args: string[]) {
      return spawnSync(process.execPath, [CLI, ...args], {
        cwd: root,
        env,
        encoding: 'utf8',
      });
    },
  };
}

describe('scan rejects what validate rejects', () => {
  it('reports an invalid cron expression and exits 1', () => {
    const p = project();
    p.add('nightly', INVALID_CRON);
    p.add('ok', globs('*.txt'));

    const validate = p.run('validate', '.claude/monitors', '--format', 'json');
    const scan = p.run('scan', '.claude/monitors', '--format', 'json');

    expect(validate.status).toBe(1);
    expect(scan.status).toBe(1);
    const output = JSON.parse(scan.stdout) as {
      monitors: { id: string }[];
      errors: { filePath: string; error: string }[];
    };
    expect(output.monitors.map((m) => m.id)).toEqual(['ok']);
    expect(output.errors).toEqual([
      {
        filePath: path.join(p.monitors, 'nightly', 'MONITOR.md'),
        error: expect.stringContaining('watch.cron') as string,
      },
    ]);
    const text = p.run('scan', '.claude/monitors', '--format', 'text');
    expect(text.stdout).toContain('watch.cron');
  });
});

describe('validate on a single monitor folder', () => {
  it('rejects an invalid monitor', () => {
    const p = project();
    const dir = p.add('nightly', INVALID_CRON);

    const result = p.run('validate', dir);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('nightly: watch.cron');
    expect(result.stdout).not.toContain('No monitors found.');
  });

  it('validates a valid monitor, ignoring markdown assets beside it', () => {
    const p = project();
    const dir = p.add('notes', globs('*.txt'));
    writeFileSync(path.join(dir, 'README.md'), 'Not a monitor.\n');

    const result = p.run('validate', dir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('notes: notes');
  });

  it('rejects a bare MONITOR.md in the monitors directory', () => {
    const p = project();
    writeFileSync(path.join(p.monitors, 'MONITOR.md'), 'anything\n');

    const result = p.run('validate', p.monitors);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Move it to <id>/MONITOR.md');
  });
});

describe('a root MONITOR.md beside flat files', () => {
  interface Checked {
    errors: { filePath: string; error: string }[];
    warnings: { id: string; warning: string }[];
  }
  const valid = `---\nname: x\nwatch:\n  ${globs('*.txt')}\n---\nHandle it.\n`;

  function mons(sibling: string) {
    const p = project();
    const dir = path.join(p.root, 'mons');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'MONITOR.md'), valid);
    writeFileSync(path.join(dir, 'broken.md'), sibling);
    writeFileSync(path.join(p.root, 'real.txt'), 'x');
    const check = (command: string) => {
      const result = p.run(command, dir, '--format', 'json');
      return {
        status: result.status,
        ...(JSON.parse(result.stdout) as Checked),
      };
    };
    return { check };
  }

  it('does not hide a broken flat monitor', () => {
    const { check } = mons('---\nname: broken\n---\nNo watch.\n');

    const validate = check('validate');
    const scan = check('scan');

    expect(validate.status).toBe(1);
    expect(validate.errors.map((e) => e.filePath)).toEqual(['broken']);
    expect(scan.status).toBe(1);
    expect(scan.errors.map((e) => path.basename(e.filePath))).toEqual([
      'broken.md',
    ]);
    for (const result of [validate, scan]) {
      expect(result.warnings.map((w) => w.id)).toEqual(['MONITOR.md']);
    }
  });

  it('names a file without frontmatter that it did not check', () => {
    const { check } = mons('No frontmatter.\n');

    for (const command of ['validate', 'scan']) {
      const result = check(command);
      expect(result.status).toBe(0);
      expect(result.warnings).toEqual([
        {
          id: 'mons',
          warning: expect.stringContaining('broken.md') as string,
        },
      ]);
    }
  });

  it('is warned about when other monitors are present', () => {
    const p = project();
    p.add('ok', globs('*.txt'));
    writeFileSync(path.join(p.monitors, 'MONITOR.md'), valid);

    const result = p.run('scan', p.monitors, '--format', 'text');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('MONITOR.md is ignored');
  });
});

describe('a monitor folder whose id is monitors', () => {
  it('is validated as one monitor', () => {
    const p = project();
    const dir = p.add('monitors', globs('*.txt'));

    const result = p.run('validate', dir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('monitors: monitors');
  });
});

describe('user-level monitors', () => {
  it('get no not-enabled notice or zero-match warning', () => {
    const p = project();
    const dir = path.join(p.home, '.claude', 'monitors', 'mine');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'MONITOR.md'),
      `---\nname: mine\nwatch:\n  ${globs('nothing/**')}\n---\nHandle it.\n`,
    );

    const result = p.run('validate', path.dirname(dir));

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('mine: mine');
    expect(result.stdout).not.toContain('Warnings');
    expect(result.stderr).not.toContain('--enable-only');
  });
});

describe('a file-fingerprint monitor that matches no files', () => {
  interface Validation {
    warnings: { id: string; warning: string }[];
  }
  interface Doctor {
    ok: boolean;
    checks: { name: string; status: string; detail: string }[];
  }

  it('is warned about by validate and not green in doctor', () => {
    const p = project();
    writeFileSync(path.join(p.root, 'real.txt'), 'x');
    p.add('matching', globs('*.txt'));
    p.add('empty', globs('missing/**'));
    expect(p.run('daemon', 'once').status).toBe(0);

    const validate = p.run('validate', '.claude/monitors', '--format', 'json');
    expect(validate.status).toBe(0);
    expect((JSON.parse(validate.stdout) as Validation).warnings).toEqual([
      {
        id: 'empty',
        warning: expect.stringContaining('match no files') as string,
      },
    ]);

    const doctor = p.run('doctor', '--json');
    const { checks } = JSON.parse(doctor.stdout) as Doctor;
    const check = (name: string) => checks.find((c) => c.name === name);
    expect(check('monitor:matching')?.status).toBe('pass');
    expect(check('monitor:empty')).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(/^Warning: .*match no files/) as string,
    });
    expect(doctor.status).toBe(0);
  });

  it('is warned about by doctor before the first observation', () => {
    const p = project();
    p.add('empty', globs('missing/**'));

    const doctor = p.run('doctor', '--json');
    const { checks } = JSON.parse(doctor.stdout) as Doctor;

    expect(checks.find((c) => c.name === 'monitor:empty')).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(
        /^Warning: .*match no files.*pending first observation/,
      ) as string,
    });
    expect(p.run('doctor').stdout).toContain('Review the warnings above.');
  });
});

describe('the not-enabled notice', () => {
  const commands = ['init second', 'validate', 'scan', 'daemon once'];

  it.each(commands)('is printed by %s', (command) => {
    const p = project({ enabled: false });
    p.add('first', globs('*.txt'));

    const result = p.run(...command.split(' '));

    expect(result.status).toBe(0);
    const notices = result.stderr
      .split('\n')
      .filter((line) => line.includes('agentmonitors init --enable-only'));
    expect(notices).toEqual([
      `Notice: monitoring is not enabled for ${p.root}; run \`agentmonitors init --enable-only\` there.`,
    ]);
  });

  it.each(commands)('is absent from %s when enabled', (command) => {
    const p = project();
    p.add('first', globs('*.txt'));

    const result = p.run(...command.split(' '));

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('--enable-only');
  });
});

describe('scan reports the warnings validate reports (#905)', () => {
  interface Warned {
    warnings: { id: string; warning: string }[];
  }

  it('matches validate in every format for zero-match globs and shell-syntax argv', () => {
    const p = project();
    p.add('typo', globs('srcc/**/*.ts'));
    p.add('shell', `type: command-poll\n  command: ['git status --porcelain']`);
    p.add('scaffold', `type: command-poll\n  command: ['ls']`);

    const validate = JSON.parse(
      p.run('validate', '.claude/monitors', '--format', 'json').stdout,
    ) as Warned;
    const scan = p.run('scan', '.claude/monitors', '--format', 'json');

    expect(validate.warnings.map((w) => w.id).sort()).toEqual([
      'scaffold',
      'shell',
      'typo',
    ]);
    expect(validate.warnings.find((w) => w.id === 'typo')?.warning).toContain(
      'watch.globs match no files',
    );
    expect(validate.warnings.find((w) => w.id === 'shell')?.warning).toContain(
      'looks like shell syntax',
    );
    expect(scan.status).toBe(0);
    expect((JSON.parse(scan.stdout) as Warned).warnings).toEqual(
      validate.warnings,
    );

    const text = p.run('scan', '.claude/monitors', '--format', 'text').stdout;
    const toon = p.run('scan', '.claude/monitors', '--format', 'toon').stdout;
    const decoded = decodeToon(toon) as Warned;
    expect(decoded.warnings).toEqual(validate.warnings);
    for (const { id, warning } of validate.warnings) {
      expect(text).toContain(`  ${id}: ${warning}`);
    }
  });

  it('prints text warnings when no monitor parsed', () => {
    const p = project();
    writeFileSync(path.join(p.monitors, 'MONITOR.md'), 'x', 'utf-8');
    writeFileSync(path.join(p.monitors, 'notes.md'), 'x', 'utf-8');

    const scan = p.run('scan', '.claude/monitors', '--format', 'text');

    expect(scan.status).toBe(1);
    expect(scan.stdout).toContain('1 file(s) failed validation');
    expect(scan.stdout).toContain('Warnings:\n  MONITOR.md: ');
  });
});
