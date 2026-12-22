/**
 * What the built CLI says about schedule and throttle timing (005 §2, §3, §6;
 * issue #907). No daemon is started here.
 */
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

const CLI = path.resolve(import.meta.dirname, '../../dist/index.cjs');

// Each case spawns the CLI several times.
vi.setConfig({ testTimeout: 30_000 });

function project() {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'schedule-throttle-')),
  );
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const monitors = path.join(root, '.claude', 'monitors');
  mkdirSync(monitors, { recursive: true });
  writeFileSync(
    path.join(root, '.claude', 'agentmonitors.local.md'),
    '---\nenabled: true\n---\n',
  );
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    AGENTMONITORS_DB: path.join(root, 'test.db'),
  };
  return {
    root,
    add(id: string, frontmatter: string) {
      const dir = path.join(monitors, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'MONITOR.md'),
        `---\nname: ${id}\n${frontmatter}\nurgency: normal\n---\nHandle it.\n`,
      );
      return path.join(dir, 'MONITOR.md');
    },
    run(...args: string[]) {
      const result = spawnSync(process.execPath, [CLI, ...args], {
        cwd: root,
        env,
        encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    },
  };
}

const schedule = (cron: string) =>
  `watch:\n  type: schedule\ncadence:\n  cron: '${cron}'`;

describe('monitor test on a schedule monitor', () => {
  // A minute that is at least an hour away from the current one.
  const otherHour = `0 ${String((new Date().getUTCHours() + 2) % 24)} * * *`;

  it.each([
    ['cadence.cron', schedule(otherHour)],
    ['legacy watch.cron', `watch:\n  type: schedule\n  cron: '${otherHour}'`],
  ])('reports no observation when not due (%s)', (_, frontmatter) => {
    const p = project();
    const file = p.add('later', frontmatter);

    const text = p.run('monitor', 'test', file);
    expect(text).toContain(`Cron: ${otherHour}`);
    expect(text).toContain('Timezone: UTC');
    expect(text).toMatch(/Next fire: \d{4}-\d\d-\d\dT\d\d:00:00\.000Z/);
    expect(text).toContain('Due now: no');
    expect(text).not.toContain('observation(s)');

    const json = JSON.parse(
      p.run('monitor', 'test', file, '--format', 'json'),
    ) as { observations: unknown[]; schedule: { dueNow: boolean } };
    expect(json.observations).toEqual([]);
    expect(json.schedule.dueNow).toBe(false);

    const preview = p.run('monitor', 'test', file, '--ignore-schedule');
    expect(preview).toContain('Due now: no');
    expect(preview).toContain('The daemon would not fire now.');
    expect(preview).toContain('1 observation(s)');
  });

  it('reports the observation when due', () => {
    const p = project();
    const file = p.add('minutely', schedule('* * * * *'));

    const text = p.run('monitor', 'test', file);
    expect(text).toContain('Due now: yes');
    expect(text).toContain('1 observation(s)');

    const json = JSON.parse(
      p.run('monitor', 'test', file, '--format', 'json'),
    ) as { observations: unknown[]; schedule: { dueNow: boolean } };
    expect(json.observations).toHaveLength(1);
    expect(json.schedule.dueNow).toBe(true);
  });
});

describe('schedule scaffold', () => {
  it('has no label and prints a verify command with a budget for both init forms', () => {
    const p = project();
    const advice =
      /set cadence\.cron to '\* \* \* \* \*'.*\n\s+agentmonitors verify \S+ --dir \.claude\/monitors --manual --timeout-ms 150000/;

    expect(p.run('init', 'tick', '--type', 'schedule')).toMatch(advice);
    expect(
      readFileSync(
        path.join(p.root, '.claude/monitors/tick/MONITOR.md'),
        'utf8',
      ),
    ).not.toContain('label:');
    p.run('validate');

    const bootstrap = project();
    expect(bootstrap.run('init', '--yes', '--type', 'schedule')).toMatch(
      advice,
    );
  });
});

describe('throttle', () => {
  it('reports the discarded count in explain without a validate warning', () => {
    const p = project();
    const state = path.join(p.root, 'state.txt');
    p.add(
      'count',
      `watch:\n  type: command-poll\n  command: ['cat', 'state.txt']\n  interval: 1s\nnotify:\n  strategy: throttle\n  suppress-for: 1h`,
    );

    expect(p.run('validate')).not.toContain('cooldown');

    // Baseline, one emitted change, then two changes inside the cooldown.
    for (const value of ['1', '2', '3', '4']) {
      writeFileSync(state, `${value}\n`);
      p.run('daemon', 'once', '.claude/monitors', '--force');
    }
    p.run('daemon', 'once', '.claude/monitors', '--force');

    const explain = p.run('monitor', 'explain', 'count', '--format', 'text');
    expect(explain).toContain('2 observation(s) discarded so far');
    expect(explain).not.toContain('genuinely');
  });
});
