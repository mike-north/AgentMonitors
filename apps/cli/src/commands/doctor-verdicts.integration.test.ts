/**
 * The built CLI's `doctor` verdict line and hints must match what it found
 * (005 §15, issue #906). No daemon is started here.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { codexAdapter } from '@agentmonitors/core';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createRuntime } from '../runtime.js';

const CLI = path.resolve(import.meta.dirname, '../../dist/index.cjs');
// Several CLI subprocesses per test.
const TIMEOUT = { timeout: 30_000 };

interface Check {
  name: string;
  status: string;
  detail: string;
  remediation: string | null;
}

function project({ enabled = true } = {}) {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'doctor-verdicts-')),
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
  writeFileSync(path.join(root, 'notes.txt'), 'one\n');
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    CODEX_HOME: path.join(root, 'home', '.codex'),
    AGENTMONITORS_DB: path.join(root, 'test.db'),
    AGENTMONITORS_SOCKET: path.join(root, 'no.sock'),
  };
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
  return {
    root,
    run,
    add(id: string, watch: string) {
      const dir = path.join(monitors, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'MONITOR.md'),
        `---\nname: ${id}\nwatch:\n  ${watch}\nurgency: normal\n---\nHandle it.\n`,
      );
    },
    doctor() {
      const text = run('doctor');
      const checks = (
        JSON.parse(run('doctor', '--json').stdout) as { checks: Check[] }
      ).checks;
      return {
        exit: text.status,
        text: text.stdout,
        verdict: text.stdout.trimEnd().split('\n').at(-1) ?? '',
        checks,
        check: (name: string) => checks.find((c) => c.name === name),
      };
    },
  };
}

const files = (glob: string) => `type: file-fingerprint\n  globs: ['${glob}']`;
const command = (argv: string[], extra = '') =>
  `type: command-poll\n  command: ${JSON.stringify(argv)}${extra}`;

describe('verdict line', TIMEOUT, () => {
  it('mentions no warnings when no check warns', () => {
    const p = project();
    p.add('notes', files('notes.txt'));

    const doctor = p.doctor();

    expect(doctor.checks.map((c) => c.status)).not.toContain('warn');
    expect(doctor.verdict).toMatch(/^Verdict: ✓ /);
    expect(doctor.verdict).not.toContain('warnings');
    expect(doctor.verdict).not.toContain('may never fire');
  });

  it('names zero-match, shell-syntax and failing-command monitors', () => {
    const p = project();
    p.add('typo', files('srcc/**'));
    p.add('piped', command(['echo', 'a', '|', 'wc']));
    p.add('broken', command([process.execPath, '-e', 'process.exit(3)']));
    expect(p.run('daemon', 'once').status).toBe(0);

    const doctor = p.doctor();

    expect(doctor.exit).toBe(0);
    expect(doctor.check('monitor:typo')?.status).toBe('warn');
    expect(doctor.check('monitor:piped')).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('looks like shell syntax') as string,
    });
    expect(doctor.verdict).toContain('typo (globs match no files)');
    expect(doctor.verdict).toContain('piped (command looks like shell syntax)');
    expect(doctor.verdict).toContain(
      'broken (command exited with status 3 on its last run)',
    );
    expect(doctor.verdict).toContain('Review the warnings above.');
  });

  it('names a command that cannot run when checks fail', () => {
    const p = project();
    p.add('missing', command(['agentmonitors-no-such-command']));
    p.run('daemon', 'once');

    const doctor = p.doctor();

    expect(doctor.exit).toBe(1);
    expect(doctor.verdict).toMatch(/^Verdict: ✗ /);
    expect(doctor.verdict).toContain(
      'may never fire: missing (command failing on its last run)',
    );
  });

  it('names a monitor of any source whose latest observation errored', () => {
    const p = project();
    execFileSync('git', ['init', '-b', 'main'], { cwd: p.root });
    p.add(
      'incoming',
      "type: incoming-changes\n  paths: ['notes.txt']\n  branch: nope",
    );
    p.run('daemon', 'once');

    expect(p.doctor().verdict).toContain(
      'may never fire: incoming (latest observation errored)',
    );
  });
});

describe('a project that is not enabled', TIMEOUT, () => {
  it('promises no automatic daemon start and points to enabling first', () => {
    const p = project({ enabled: false });
    p.add('notes', files('notes.txt'));

    const doctor = p.doctor();

    expect(doctor.check('project-enabled')?.status).toBe('fail');
    expect(doctor.text).not.toContain('automatically');
    for (const name of [
      'daemon-reachable',
      'lead-session',
      'monitor:notes',
      'delivery-verdict',
    ]) {
      expect(
        doctor.check(name)?.remediation?.match(/Enable monitoring first/g),
      ).toHaveLength(1);
    }
  });
});

describe('a static warning on a monitor with another finding', TIMEOUT, () => {
  it('stays on the line that reports a failing run', () => {
    const p = project();
    p.add('piped', command(['ls', '|', 'wc']));
    p.run('daemon', 'once');

    const check = p.doctor().check('monitor:piped');

    expect(check?.detail).toMatch(/^Warning: .*looks like shell syntax/);
    expect(check?.detail).toContain('command exited with status');
  });

  it('stays on the line that reports an errored run', () => {
    const p = project();
    p.add('piped', command(['agentmonitors-no-such-command', '|', 'wc']));
    p.run('daemon', 'once');

    expect(p.doctor().check('monitor:piped')?.detail).toMatch(
      /^Warning: .*looks like shell syntax.*latest observation errored/,
    );
  });

  it('stays on the never-observed line', () => {
    const p = project();
    p.add('typo', files('srcc/**'));
    // An open session with no observation is a failure, not pending.
    const runtime = createRuntime(path.join(p.root, 'test.db'));
    runtime.openSession(
      codexAdapter.createSessionInput({
        hostSessionId: 'codex-1',
        workspacePath: p.root,
      }),
    );

    const check = p.doctor().check('monitor:typo');

    expect(check?.status).toBe('fail');
    expect(check?.detail).toMatch(/^Warning: .*never observed/);
  });
});

describe('codex-workspace-hooks without hooks', TIMEOUT, () => {
  const INSTALL = 'agentmonitors init --host codex';

  it('warns after the hooks are removed from a .codex workspace', () => {
    const p = project();
    p.add('notes', files('notes.txt'));
    expect(p.run('init', '--host', 'codex').status).toBe(0);
    const hooks = path.join(p.root, '.codex', 'hooks.json');
    expect(existsSync(hooks)).toBe(true);
    rmSync(hooks);

    const doctor = p.doctor();

    expect(doctor.check('codex-workspace-hooks')).toMatchObject({
      status: 'warn',
      remediation: expect.stringContaining(INSTALL) as string,
    });
  });

  it('warns when a Codex session was recorded', () => {
    const p = project();
    const runtime = createRuntime(path.join(p.root, 'test.db'));
    const session = runtime.openSession(
      codexAdapter.createSessionInput({
        hostSessionId: 'codex-1',
        workspacePath: p.root,
      }),
    );
    runtime.closeSession(session.id);

    expect(p.doctor().check('codex-workspace-hooks')).toMatchObject({
      status: 'warn',
      remediation: expect.stringContaining(INSTALL) as string,
    });
  });

  it('names the install command on the skipped line otherwise', () => {
    const p = project();

    expect(p.doctor().check('codex-workspace-hooks')).toMatchObject({
      status: 'skip',
      detail: expect.stringContaining(INSTALL) as string,
    });
  });
});

describe('the time of an errored run', TIMEOUT, () => {
  const rollupTime = (check: Check | undefined) =>
    Date.parse(/last-observed=(\S+)/.exec(check?.detail ?? '')?.[1] ?? '');

  it('dates last-observed by the errored observation', async () => {
    const p = project();
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: p.root, stdio: 'ignore' });
    git('init', '-b', 'main');
    git('add', 'notes.txt');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'one');
    const watch = (branch: string) =>
      `type: incoming-changes\n  paths: ['notes.txt']\n  branch: ${branch}`;
    p.add('incoming', watch('main'));
    p.run('daemon', 'once');
    const succeeded = rollupTime(p.doctor().check('monitor:incoming'));

    await delay(2100);
    p.add('incoming', watch('no-such-branch'));
    const editedAt = Date.now();
    p.run('daemon', 'once', '--force');

    const errored = rollupTime(p.doctor().check('monitor:incoming'));
    expect(errored).toBeGreaterThan(succeeded);
    // History rows are stored to the second.
    expect(errored).toBeGreaterThanOrEqual(editedAt - 1000);
  });

  it('dates the errored-run hint by the errored observation', async () => {
    const p = project();
    const argv = [process.execPath, '-e', 'process.exit(3)'];
    p.add('poll', command(argv));
    p.run('daemon', 'once');

    await delay(2100);
    // Keyed collection turns the non-JSON, non-zero run into an errored one.
    p.add(
      'poll',
      command(
        argv,
        '\n  change-detection:\n    strategy: json-diff\n    collection:\n      path: items\n      key: id',
      ),
    );
    const editedAt = Date.now();
    p.run('daemon', 'once', '--force');

    const check = p.doctor().check('monitor:poll');
    const hinted = Date.parse(
      /last run at (\S+Z)/.exec(check?.remediation ?? '')?.[1] ?? '',
    );
    expect(hinted).toBeGreaterThanOrEqual(editedAt - 1000);
    expect(hinted).toBe(rollupTime(check));
  });
});
