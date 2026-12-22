/** Monitors that would silently not do what was written, on the built bundle (001 §3). */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI = path.resolve(__dirname, '../../dist/index.cjs');

describe('unknown keys, schedule cron and init --enable-only', () => {
  let root: string;

  function monitor(tree: string, id: string, frontmatter: string): void {
    const dir = path.join(root, tree, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'MONITOR.md'),
      `---\n${frontmatter}\n---\nbody\n`,
    );
  }

  function run(...args: string[]) {
    return spawnSync(process.execPath, [CLI, ...args], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: root,
        XDG_DATA_HOME: root,
        AGENTMONITORS_SOCKET: path.join(root, 'absent.sock'),
      },
    });
  }

  const typos = [
    'urgncy: unknown key, ignored. Did you mean "urgency"?',
    'notfy: unknown key, ignored. Did you mean "notify"?',
    'cadance: unknown key, ignored. Did you mean "cadence"?',
    'globs: unknown key, ignored. Put it under "watch".',
    'watch.ignroe: unknown key for source "file-fingerprint", ignored. Did you mean "ignore"?',
    'watch.intervall: unknown key for source "file-fingerprint", ignored. Did you mean "interval"?',
  ];

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'am-strict-'));
    monitor(
      'typos',
      'typo',
      [
        'urgncy: high',
        'notfy: {}',
        'cadance: {}',
        'globs: [x]',
        'watch:',
        '  type: file-fingerprint',
        '  globs: [x]',
        '  ignroe: [y]',
        '  intervall: 5s',
      ].join('\n'),
    );
    monitor('bare', 'bare', 'watch:\n  type: schedule');
    monitor(
      'misspelled',
      'crn',
      'watch:\n  type: schedule\n  crn: "0 9 * * *"',
    );
    monitor(
      'misspelled',
      'cadance',
      'watch:\n  type: schedule\ncadance:\n  cron: "0 9 * * *"',
    );
    monitor(
      'interval',
      'interval',
      'watch:\n  type: schedule\ncadence:\n  interval: 5m',
    );
    monitor(
      'interval',
      'legacy-interval',
      'watch:\n  type: schedule\n  interval: 10m',
    );
    monitor(
      'zone',
      'zone',
      'watch:\n  type: file-fingerprint\n  globs: [x]\n  timezone: UTC',
    );
    for (const [id, block] of [
      ['cadence', 'watch:\n  type: schedule\ncadence:\n  cron: "0 0 30 2 *"'],
      ['legacy', 'watch:\n  type: schedule\n  cron: "0 0 31 4,6 *"'],
      [
        'rollup',
        'watch:\n  type: schedule\n  cron: "0 9 * * *"\nnotify:\n  strategy: rollup\n  window: "0 0 30 2 *"',
      ],
    ] as const) {
      monitor('never', id, block);
    }
    monitor(
      'good',
      'leap',
      'watch:\n  type: schedule\ncadence:\n  cron: "0 0 29 2 *"',
    );
    monitor(
      'good',
      'legacy',
      'watch:\n  type: schedule\n  cron: "0 9 * * 1"\n  timezone: UTC\n  label: x',
    );
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('validate warns on unknown keys and stays successful', () => {
    const { stdout, status } = run('validate', 'typos');
    expect(status).toBe(0);
    expect(stdout).toContain('Valid monitors: 1');
    expect(stdout).toContain(`Warnings: ${String(typos.length)}`);
    for (const warning of typos) expect(stdout).toContain(`typo: ${warning}`);
  });

  it('scan reports the same warnings', () => {
    const text = run('scan', 'typos', '--format', 'text');
    expect(text.status).toBe(0);
    for (const warning of typos)
      expect(text.stdout).toContain(`typo: ${warning}`);
    const { warnings } = JSON.parse(
      run('scan', 'typos', '--format', 'json').stdout,
    ) as { warnings: { id: string; warning: string }[] };
    expect(warnings.map((w) => w.warning).sort()).toStrictEqual(
      [...typos].sort(),
    );
  });

  it('doctor reports the same warnings', () => {
    const report = JSON.parse(
      run('doctor', '--dir', 'typos', '--json').stdout,
    ) as {
      checks: { name: string; status: string; detail: string }[];
      monitors: { valid: boolean; warnings: string[] }[];
    };
    expect(report.monitors[0]?.valid).toBe(true);
    expect([...(report.monitors[0]?.warnings ?? [])].sort()).toStrictEqual(
      [...typos].sort(),
    );
    const check = report.checks.find((c) => c.name === 'monitors-valid');
    expect(check?.status).toBe('pass');
    expect(check?.detail).toContain(`typo: ${String(typos[0])}`);
  });

  it('rejects a schedule with neither a cron nor an interval', () => {
    const { stdout, status } = run('validate', 'bare');
    expect(status).toBe(1);
    expect(stdout).toContain(
      'a schedule monitor needs cadence.cron/watch.cron or an explicit interval',
    );
    expect(stdout).toContain('cadence: { cron: "0 9 * * 1-5" }');
  });

  it('accepts schedules that set only an explicit interval', () => {
    const { stdout, status } = run('validate', 'interval');
    expect(status).toBe(0);
    expect(stdout).toContain('Valid monitors: 2');
    expect(stdout).not.toContain('Warnings');
  });

  it('says a timezone needs a cron beside it', () => {
    expect(run('validate', 'zone').stdout).toContain(
      'watch.timezone: unknown key for source "file-fingerprint", ignored. It belongs under "cadence", next to a "cron".',
    );
  });

  it('names the misspelling behind a missing cron', () => {
    const { stdout, status } = run('validate', 'misspelled');
    expect(status).toBe(1);
    expect(stdout).toContain('found watch.crn: did you mean "cron"?');
    expect(stdout).toContain('found cadance: did you mean "cadence"?');
    expect(stdout).not.toContain('.;');
    expect(stdout).toContain(
      'cadance: unknown key, ignored. Did you mean "cadence"?',
    );
  });

  it('rejects a cron that can never match', () => {
    const { stdout, status } = run('validate', 'never');
    expect(status).toBe(1);
    expect(stdout).toContain('Invalid monitors: 3');
    expect(stdout).toContain('cadence: cadence.cron: Can never match');
    expect(stdout).toContain('legacy: watch.cron: Can never match');
    expect(stdout).toContain('rollup: notify.window: Can never match');
  });

  it('accepts a leap-day cron and the legacy schedule spelling quietly', () => {
    const { stdout, status } = run('validate', 'good');
    expect(status).toBe(0);
    expect(stdout).toContain('Valid monitors: 2');
    expect(stdout).not.toContain('Warnings');
  });

  it('init <name> --enable-only fails without scaffolding', () => {
    const { stderr, status } = run('init', 'foo', '--enable-only');
    expect(status).not.toBe(0);
    expect(stderr).toContain(
      '--enable-only is only supported for project bootstrap',
    );
    expect(existsSync(path.join(root, '.claude'))).toBe(false);
  });
});
