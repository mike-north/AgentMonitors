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
    HOME: root,
    XDG_DATA_HOME: path.join(root, 'data'),
    AGENTMONITORS_DB: path.join(root, 'test.db'),
  };
  return {
    root,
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
        error: expect.stringContaining('scope.cron') as string,
      },
    ]);
    const text = p.run('scan', '.claude/monitors', '--format', 'text');
    expect(text.stdout).toContain('scope.cron');
  });
});

describe('validate on a single monitor folder', () => {
  it('rejects an invalid monitor', () => {
    const p = project();
    const dir = p.add('nightly', INVALID_CRON);

    const result = p.run('validate', dir);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('nightly: scope.cron');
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
      status: 'idle',
      detail: expect.stringMatching(/^Warning: .*match no files/) as string,
    });
    expect(doctor.status).toBe(0);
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
