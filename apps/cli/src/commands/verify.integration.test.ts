/**
 * Integration tests for `agentmonitors verify` (issue #399).
 *
 * These spawn the built CLI as a subprocess against a real temp workspace.
 * `verify` itself boots and tears down an isolated daemon internally, so the
 * test only invokes the one command and asserts the PASS/FAIL verdict, the
 * delivered additionalContext, the failing stage, and scratch cleanup — the
 * whole point of the command is that the caller does none of the manual recipe.
 *
 * @see docs/specs/005-cli-reference.md §16
 */
import {
  execFile,
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
  type ExecFileSyncOptions,
} from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  onTestFinished,
  vi,
} from 'vitest';
import {
  createDb,
  RuntimeStore,
  type MonitorEventRecord,
  type VerifyArtifactRecord,
} from '@agentmonitors/core';
import { assertVerifySucceeded } from '../test-support/verify-result.js';
import { listObservationHistoryClient } from '../runtime-client.js';

const CLI_PATH = path.resolve(__dirname, '../../dist/index.cjs');

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Run the CLI. Strips ambient AGENTMONITORS_* so an isolated verify run never
 * inherits the developer's real socket/db (mirrors cli.integration.test.ts).
 */
function run(args: string[], cwd: string): RunResult {
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) =>
        value !== undefined &&
        key !== 'AGENTMONITORS_SOCKET' &&
        key !== 'AGENTMONITORS_DB',
    ) as [string, string][],
  );
  const opts: ExecFileSyncOptions = { encoding: 'utf-8', env, cwd };
  try {
    const stdout = execFileSync('node', [CLI_PATH, ...args], opts) as string;
    return { stdout, stderr: '', exitCode: 0 };
  } catch (err) {
    const e = err as { stdout: string; stderr: string; status: number };
    return {
      stdout: (e.stdout ?? '') as string,
      stderr: (e.stderr ?? '') as string,
      exitCode: e.status ?? 1,
    };
  }
}

function writeMonitor(
  workspace: string,
  id: string,
  frontmatter: string,
): void {
  const dir = path.join(workspace, '.claude', 'monitors', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'MONITOR.md'),
    `---\n${frontmatter}\n---\nWhen this changes, review it.\n`,
    'utf-8',
  );
  // verify refuses a workspace that was never enabled (issue #852).
  const local = path.join(workspace, '.claude', 'agentmonitors.local.md');
  if (!existsSync(local))
    writeFileSync(local, '---\nenabled: true\n---\n', 'utf-8');
}

/** Files matching the auto-trigger scratch name (must be gone after cleanup). */
/**
 * The verify-artifact ownership records the workspace daemon's database holds
 * (issue #562), read through a short-lived connection of our own.
 */
function verifyArtifactsIn(dbPath: string | undefined): VerifyArtifactRecord[] {
  if (dbPath === undefined) throw new Error('AGENTMONITORS_DB is not set');
  const db = createDb(dbPath);
  try {
    return new RuntimeStore(db).listVerifyArtifacts();
  } finally {
    // RuntimeDb hides its driver; close only the connection opened here.
    (db as unknown as { $client: { close(): void } }).$client.close();
  }
}

function scratchFiles(workspace: string): string[] {
  return readdirSync(workspace).filter((name) =>
    name.includes('agentmonitors-verify-'),
  );
}

describe('agentmonitors verify', () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'verify-it-'));
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('reaches PASS on a real file-fingerprint change and delivers additionalContext (criterion 1)', () => {
    const ws = path.join(tempDir, 'pass');
    mkdirSync(ws, { recursive: true });
    // normal urgency → post-compact recap: proves end-to-end delivery WITHOUT
    // the 15s high-urgency claim-settle window, keeping the test fast. A 1s
    // interval keeps the budget small.
    writeMonitor(
      ws,
      'docs-watch',
      `name: Docs watch\nwatch:\n  type: file-fingerprint\n  globs:\n    - '*.md'\n  cwd: ${JSON.stringify(ws)}\n  interval: '1s'\nurgency: normal`,
    );
    writeFileSync(path.join(ws, 'readme.md'), 'hello', 'utf-8');

    const result = run(
      ['verify', 'docs-watch', '--workspace', ws, '--format', 'json'],
      ws,
    );
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      stages: { name: string; status: string }[];
      additionalContext: string | null;
    };
    expect(report.ok).toBe(true);
    // Every pipeline stage passed through delivery.
    const deliver = report.stages.find((s) => s.name === 'deliver');
    expect(deliver?.status).toBe('pass');
    // The delivered proof artifact carries the monitor body.
    expect(report.additionalContext).toBeTruthy();
    expect(report.additionalContext).toContain('review it');

    // Criterion 4: the scratch file it created was cleaned up.
    expect(scratchFiles(ws)).toHaveLength(0);
  }, 60_000);

  it('runs the verify command that init prints for a schedule scaffold (#907)', () => {
    const ws = path.join(tempDir, 'schedule-scaffold');
    mkdirSync(ws, { recursive: true });
    const init = run(['init', 'tick', '--type', 'schedule'], ws);
    const printed = /agentmonitors (verify tick .*)$/m.exec(init.stdout)?.[1];
    expect(printed, init.stdout).toBeDefined();
    expect(run(['init', '--enable-only'], ws).exitCode).toBe(0);

    // Follow the printed advice: a minute cron for the test.
    const file = path.join(ws, '.claude/monitors/tick/MONITOR.md');
    writeFileSync(
      file,
      readFileSync(file, 'utf-8').replace(/cron: .*/, "cron: '* * * * *'"),
    );

    const result = run((printed ?? '').split(' '), ws);
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
  }, 320_000);

  it('reaches PASS on a debounce monitor even though `no-change` ticks occur while it settles (regression)', () => {
    const ws = path.join(tempDir, 'debounce');
    mkdirSync(ws, { recursive: true });
    // A debounce notify holds the observed change for `settle-for` before it
    // emits. The post-trigger observation history is therefore
    // [suppressed, no-change, …, triggered@flush]: a genuine `no-change` row
    // appears WHILE the batch settles, before the emitting `triggered` row.
    // Pre-fix, verify fail-fast on that first `no-change` and reported a false
    // "no change detected"; post-fix it recognizes the `suppressed` row as
    // "settling" and keeps polling until the flush. 1s interval + 2s settle
    // keeps the budget comfortably under the test timeout.
    writeMonitor(
      ws,
      'debounced',
      `name: Debounced\nwatch:\n  type: file-fingerprint\n  globs:\n    - '*.md'\n  cwd: ${JSON.stringify(ws)}\n  interval: '1s'\nnotify:\n  strategy: debounce\n  settle-for: '2s'\nurgency: normal`,
    );
    writeFileSync(path.join(ws, 'readme.md'), 'hello', 'utf-8');

    const result = run(
      ['verify', 'debounced', '--workspace', ws, '--format', 'json'],
      ws,
    );
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      failure: { kind: string } | null;
      stages: { name: string; status: string }[];
      additionalContext: string | null;
    };
    expect(report.ok).toBe(true);
    // Crucially, the observe stage passed rather than false-failing no-change.
    expect(report.stages.find((s) => s.name === 'observe')?.status).toBe(
      'pass',
    );
    expect(report.stages.find((s) => s.name === 'deliver')?.status).toBe(
      'pass',
    );
    expect(report.additionalContext).toContain('review it');
    expect(scratchFiles(ws)).toHaveLength(0);
  }, 60_000);

  it('writes a scratch file that matches the globs of the documented config-file monitor (#839)', () => {
    const ws = path.join(tempDir, 'config-glob');
    mkdirSync(ws, { recursive: true });
    // The reported repro, scaffolded by the real `init` commands.
    expect(run(['init', '--enable-only'], ws).exitCode).toBe(0);
    const init = run(
      [
        'init',
        'config-watcher',
        '--glob',
        '*.config.ts',
        '--glob',
        'tsconfig.json',
      ],
      ws,
    );
    expect(init.exitCode, init.stderr).toBe(0);
    writeFileSync(path.join(ws, 'tsconfig.json'), '{}\n', 'utf-8');
    writeFileSync(path.join(ws, 'vite.config.ts'), 'export default {}\n');

    // `spawnSync` keeps stderr, where the up-front statement goes, on success.
    const result = spawnSync(
      'node',
      [
        CLI_PATH,
        'verify',
        'config-watcher',
        '--dir',
        '.claude/monitors',
        '--format',
        'json',
      ],
      { cwd: ws, encoding: 'utf-8' },
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const report = JSON.parse(result.stdout) as {
      stages: { name: string; status: string; detail: string }[];
    };
    expect(report.stages.find((s) => s.name === 'trigger')?.detail).toMatch(
      /^wrote scratch file agentmonitors-verify-[0-9a-f]{12}\.config\.ts$/,
    );
    // Stated before anything runs: what is written, removed, and where.
    expect(result.stderr).toMatch(
      /^\[verify\] will write and then remove a scratch file: .*config-glob[/\\]agentmonitors-verify-[0-9a-f]{12}\.config\.ts\n/,
    );
    expect(scratchFiles(ws)).toHaveLength(0);
  }, 90_000);

  it.each([
    ['a glob no scratch name can match', "globs:\n    - 'data-*/report.md'"],
    [
      'an ignore list covering every match',
      "globs:\n    - '*.md'\n  ignore:\n    - 'agentmonitors-*'",
    ],
    [
      'a pattern list whose only literal entry is not edited',
      "globs:\n    - 'data-*/report.md'\n    - 'notes.md'",
    ],
  ])(
    'FAILs at once, without booting a daemon, for %s (#839)',
    (_, watch) => {
      const ws = mkdtempSync(path.join(tempDir, 'underivable-'));
      writeMonitor(
        ws,
        'nc',
        `name: NC\nwatch:\n  type: file-fingerprint\n  ${watch}\n  interval: '10m'\nurgency: normal`,
      );

      const result = run(
        ['verify', 'nc', '--workspace', ws, '--format', 'json'],
        ws,
      );
      expect(result.exitCode).toBe(1);
      const report = JSON.parse(result.stdout) as {
        failure: { kind: string; message: string } | null;
        stages: { name: string; status: string }[];
      };
      expect(report.failure?.kind).toBe('setup');
      expect(report.failure?.message).toContain('--trigger-cmd');
      expect(report.failure?.message).toContain('--manual');
      if (watch.includes('notes.md')) {
        expect(report.failure?.message).toContain(
          'pattern globs (data-*/report.md)',
        );
      }
      expect(report.stages.map((s) => s.name)).toEqual(['trigger']);
      expect(scratchFiles(ws)).toHaveLength(0);
    },
    30_000,
  );

  it('FAILs in a workspace that was never enabled, names `init --enable-only`, and passes once enabled (#852)', () => {
    const ws = mkdtempSync(path.join(tempDir, 'never-enabled-'));
    const init = run(['init', 'cfg', '--glob', 'tsconfig.json'], ws);
    expect(init.exitCode, init.stderr).toBe(0);

    const refused = run(['verify', 'cfg', '--format', 'json'], ws);
    expect(refused.exitCode, refused.stdout).toBe(1);
    const report = JSON.parse(refused.stdout) as {
      ok: boolean;
      failure: { kind: string; message: string };
      stages: { name: string; status: string }[];
    };
    expect(report.ok).toBe(false);
    expect(report.failure.kind).toBe('setup');
    expect(report.failure.message).toContain(
      'agentmonitors init --enable-only',
    );
    expect(report.stages).toMatchObject([{ name: 'enabled', status: 'fail' }]);
    expect(existsSync(path.join(ws, 'tsconfig.json'))).toBe(false);
    expect(existsSync(path.join(ws, '.agentmonitors'))).toBe(false);

    expect(run(['init', '--enable-only'], ws).exitCode).toBe(0);
    const passed = run(['verify', 'cfg'], ws);
    expect(passed.exitCode, passed.stdout).toBe(0);
    expect(passed.stdout).toContain('PASS  cfg delivers end-to-end');
  }, 90_000);

  it.each([
    { urgency: 'normal', turn: /Monitored changes are pending/ },
    { urgency: 'low', turn: null },
  ])(
    'states what it proved and what an ordinary turn delivers for $urgency urgency, then removes what it created (#852)',
    ({ urgency, turn }) => {
      const ws = mkdtempSync(path.join(tempDir, `turn-${urgency}-`));
      // A wildcard prefix directory that does not exist yet: verify creates it
      // and its parent for the scratch file.
      writeMonitor(
        ws,
        'm',
        `name: M\nwatch:\n  type: file-fingerprint\n  globs:\n    - 'nomatch/deeper/*.txt'\n  interval: '1s'\nurgency: ${urgency}`,
      );

      const result = run(
        ['verify', 'm', '--workspace', ws, '--format', 'json'],
        ws,
      );
      expect(result.exitCode, result.stdout).toBe(0);
      const report = JSON.parse(result.stdout) as {
        provenLifecycle: string;
        ordinaryTurnContext: string | null;
        additionalContext: string;
        sampleNotice: string;
      };
      expect(report.provenLifecycle).toBe('post-compact');
      if (turn) expect(report.ordinaryTurnContext).toMatch(turn);
      else expect(report.ordinaryTurnContext).toBeNull();
      // The turn claim did not consume the recap.
      expect(report.additionalContext).toContain('review it');
      expect(report.sampleNotice).toContain('do not run');
      expect(existsSync(path.join(ws, 'nomatch'))).toBe(false);
      expect(existsSync(path.join(ws, '.agentmonitors'))).toBe(false);
    },
    60_000,
  );

  it('removes only its own directories, keeping those that existed (#852)', () => {
    const ws = mkdtempSync(path.join(tempDir, 'keep-dirs-'));
    const other = path.join(ws, '.agentmonitors', 'sessions', 'someone-else');
    mkdirSync(other, { recursive: true });
    mkdirSync(path.join(ws, 'logs'));
    writeMonitor(
      ws,
      'm',
      `name: M\nwatch:\n  type: file-fingerprint\n  globs:\n    - 'logs/*.txt'\n  interval: '1s'\nurgency: normal`,
    );

    const result = run(['verify', 'm', '--workspace', ws], ws);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.stdout).toContain('Proved: post-compact delivery');
    expect(result.stdout).toContain('An ordinary turn (UserPromptSubmit)');
    expect(result.stdout).toContain('do not run the commands in it');
    expect(readdirSync(path.join(ws, 'logs'))).toEqual([]);
    expect(readdirSync(path.dirname(other))).toEqual(['someone-else']);
  }, 60_000);

  it('FAILs with the observe stage when the trigger changes nothing observable (no-change)', () => {
    const ws = path.join(tempDir, 'nochange');
    mkdirSync(ws, { recursive: true });
    writeMonitor(
      ws,
      'nc',
      `name: NC\nwatch:\n  type: file-fingerprint\n  globs:\n    - '*.md'\n  cwd: ${JSON.stringify(ws)}\n  interval: '1s'\nurgency: normal`,
    );
    writeFileSync(path.join(ws, 'readme.md'), 'orig', 'utf-8');

    const result = run(
      [
        'verify',
        'nc',
        '--workspace',
        ws,
        '--trigger-cmd',
        'true',
        '--format',
        'json',
      ],
      ws,
    );
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      failure: { kind: string } | null;
      stages: { name: string; status: string }[];
    };
    expect(report.ok).toBe(false);
    expect(report.failure?.kind).toBe('no-change');
    const observe = report.stages.find((s) => s.name === 'observe');
    expect(observe?.status).toBe('fail');
  }, 60_000);

  it('FAILs with a budget-exceeded verdict when a manual run gets no change in time', () => {
    const ws = path.join(tempDir, 'budget');
    mkdirSync(ws, { recursive: true });
    writeMonitor(
      ws,
      'm',
      `name: M\nwatch:\n  type: file-fingerprint\n  globs:\n    - '*.md'\n  cwd: ${JSON.stringify(ws)}\n  interval: '1s'\nurgency: normal`,
    );
    writeFileSync(path.join(ws, 'readme.md'), 'hello', 'utf-8');

    // --manual + a short --timeout-ms, and we make NO change → the detect phase
    // exhausts its budget and reports budget-exceeded on the observe stage.
    const result = run(
      [
        'verify',
        'm',
        '--workspace',
        ws,
        '--manual',
        '--timeout-ms',
        '3000',
        '--format',
        'json',
      ],
      ws,
    );
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      failure: { kind: string } | null;
      stages: { name: string; status: string }[];
    };
    expect(report.ok).toBe(false);
    expect(report.failure?.kind).toBe('budget-exceeded');
    expect(report.stages.find((s) => s.name === 'observe')?.status).toBe(
      'fail',
    );
  }, 60_000);

  it('reaches PASS on a non-auto-triggerable command-poll monitor via --trigger-cmd in a single self-contained call (issue #413)', () => {
    const ws = path.join(tempDir, 'trigger-cmd');
    mkdirSync(ws, { recursive: true });
    // command-poll cannot be auto-triggered — verify has no way to fabricate a
    // change for it. Pre-#413 the only path was --manual, which BLOCKS waiting
    // for an out-of-band change and can't be driven by a call-and-return agent
    // (one shell command per tool call). --trigger-cmd makes verify run the
    // change itself: the monitor `cat`s an absolute watched file, and the
    // trigger rewrites that file's contents, so the whole
    // daemon→observe→materialize→deliver pipeline completes in ONE invocation.
    // Absolute paths keep the command output independent of any daemon cwd. A 1s
    // interval keeps the budget small.
    const watched = path.join(ws, 'watched.txt');
    writeMonitor(
      ws,
      'cmd-watch',
      `name: Cmd watch\nwatch:\n  type: command-poll\n  command:\n    - cat\n    - ${JSON.stringify(watched)}\n  interval: '1s'\nurgency: normal`,
    );
    writeFileSync(watched, 'baseline contents\n', 'utf-8');

    const result = run(
      [
        'verify',
        'cmd-watch',
        '--workspace',
        ws,
        '--trigger-cmd',
        `printf 'changed by trigger\\n' > ${JSON.stringify(watched)}`,
        '--format',
        'json',
      ],
      ws,
    );
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      stages: { name: string; status: string; detail: string }[];
      additionalContext: string | null;
    };
    expect(report.ok).toBe(true);
    // The trigger stage ran the command itself (not the file-fingerprint scratch
    // path), and delivery completed end-to-end.
    const trigger = report.stages.find((s) => s.name === 'trigger');
    expect(trigger?.status).toBe('pass');
    expect(trigger?.detail).toContain('printf');
    expect(report.stages.find((s) => s.name === 'deliver')?.status).toBe(
      'pass',
    );
    expect(report.additionalContext).toContain('review it');
  }, 60_000);

  it('FAILs with a `setup` verdict when --trigger-cmd exits non-zero (a broken trigger command, not a monitor problem)', () => {
    const ws = path.join(tempDir, 'trigger-cmd-fail');
    mkdirSync(ws, { recursive: true });
    const watched = path.join(ws, 'watched.txt');
    writeMonitor(
      ws,
      'cmd-watch',
      `name: Cmd watch\nwatch:\n  type: command-poll\n  command:\n    - cat\n    - ${JSON.stringify(watched)}\n  interval: '1s'\nurgency: normal`,
    );
    writeFileSync(watched, 'baseline contents\n', 'utf-8');

    const result = run(
      [
        'verify',
        'cmd-watch',
        '--workspace',
        ws,
        '--trigger-cmd',
        'exit 3',
        '--format',
        'json',
      ],
      ws,
    );
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      failure: { kind: string; message: string } | null;
      stages: { name: string; status: string }[];
    };
    expect(report.ok).toBe(false);
    expect(report.failure?.kind).toBe('setup');
    expect(report.failure?.message).toContain('--trigger-cmd');
    expect(report.stages.find((s) => s.name === 'trigger')?.status).toBe(
      'fail',
    );
  }, 60_000);

  it('reaches PASS when --trigger-cmd blocks well past the poll interval before making its change (issue #416: observeFrom must start after fire() returns)', () => {
    const ws = path.join(tempDir, 'trigger-cmd-slow');
    mkdirSync(ws, { recursive: true });
    const watched = path.join(ws, 'watched.txt');
    writeMonitor(
      ws,
      'cmd-watch-slow',
      `name: Cmd watch slow\nwatch:\n  type: command-poll\n  command:\n    - cat\n    - ${JSON.stringify(watched)}\n  interval: '1s'\nurgency: normal`,
    );
    writeFileSync(watched, 'baseline contents\n', 'utf-8');

    // `fire()` for --trigger-cmd is a synchronous, blocking execSync — the
    // isolated daemon (a separate process) keeps polling on its own 1s
    // interval while it blocks, and will very likely record a `no-change`
    // observation timestamped mid-sleep (the file hasn't been rewritten yet).
    // The post-trigger filter must exclude that stray tick — if it instead
    // used a timestamp captured BEFORE fire() started (as it did pre-fix),
    // that mid-sleep `no-change` row would be counted as "post-trigger" and
    // fail verify fast, even though the real change is still coming.
    const result = run(
      [
        'verify',
        'cmd-watch-slow',
        '--workspace',
        ws,
        '--trigger-cmd',
        `sleep 2 && printf 'changed by slow trigger\\n' > ${JSON.stringify(watched)}`,
        '--timeout-ms',
        '10000',
        '--format',
        'json',
      ],
      ws,
    );
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      failure: { kind: string; message: string } | null;
      stages: { name: string; status: string }[];
    };
    expect(report.ok).toBe(true);
    expect(report.stages.find((s) => s.name === 'observe')?.status).toBe(
      'pass',
    );
  }, 30_000);

  it("reaches PASS end-to-end when a real triggered change is observed after the un-extended detect deadline but before the observe stage's no-change-confirm deadline (issue #442 round 20)", () => {
    const ws = path.join(tempDir, 'trigger-cmd-late-observe');
    mkdirSync(ws, { recursive: true });
    const watched = path.join(ws, 'watched.txt');
    // 20s interval, normal urgency, no --timeout-ms override: budget.detectMs =
    // interval(20s) + settle(0) + claim-settle(0) + margin(25% = 5s) = 25s;
    // budget.noChangeConfirmMs = 2*interval + margin = 45s. The observe stage's
    // OWN deadline is extended (round 19) to the larger of the two — 45s — but
    // pre-fix, materialize/deliver still polled against the un-extended 25s
    // `detectDeadline`. A SMALL interval can't reproduce this: with the 5s
    // margin floor dominating, the observe stage's round-19 two-distinct-row
    // `no-change` discriminator would fail-fast well before a slow trigger's
    // real change ever lands (verified empirically — see git history for this
    // test). A large interval is required so genuinely only ONE stale
    // `no-change` tick occurs before the real change (never reaching the
    // two-row bar), while the real `triggered` row still lands past the
    // un-extended `detectDeadline`.
    writeMonitor(
      ws,
      'cmd-watch-late',
      `name: Cmd watch late\nwatch:\n  type: command-poll\n  command:\n    - cat\n    - ${JSON.stringify(watched)}\n  interval: '20s'\nurgency: normal`,
    );
    writeFileSync(watched, 'baseline contents\n', 'utf-8');

    // The trigger command backgrounds its own change in a fully-detached
    // subshell (stdio redirected away from the piped `execSync` streams, so
    // `fire()` returns almost immediately instead of blocking on the
    // background job's inherited pipe) — `observeFrom` starts at ~t=0s while
    // the real file rewrite lands at t≈30s: after the first post-trigger tick
    // (~20s, genuinely sees no change yet — one `no-change` row, never
    // reaching round 19's two-row bar) but comfortably before the second tick
    // (~40s, which observes the already-written file as `triggered`) — landing
    // inside the [25s, 45s] round-19 extension window, past the un-extended
    // 25s `detectDeadline`. This is the reviewer's deterministic repro:
    // pre-fix, observe passes around t≈40s, but materialize's own deadline
    // (still the un-carried 25s `detectDeadline`) had already expired, so
    // materialize immediately failed `budget-exceeded` even though the event
    // was durable (reproduced against the pre-fix code before this test was
    // added).
    const result = run(
      [
        'verify',
        'cmd-watch-late',
        '--workspace',
        ws,
        '--trigger-cmd',
        `(sleep 30 && printf 'changed by delayed background trigger\\n' > ${JSON.stringify(watched)}) </dev/null >/dev/null 2>&1 &`,
        '--format',
        'json',
      ],
      ws,
    );
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      failure: { kind: string; message: string } | null;
      stages: { name: string; status: string; detail: string }[];
      additionalContext: string | null;
    };
    expect(report.ok).toBe(true);
    expect(report.failure).toBeNull();
    // The whole pipeline — not just observe — must complete: materialize and
    // deliver are the two stages that pre-fix inherited the already-expired
    // `detectDeadline` and failed regardless of the observe outcome.
    expect(report.stages.find((s) => s.name === 'observe')?.status).toBe(
      'pass',
    );
    expect(report.stages.find((s) => s.name === 'materialize')?.status).toBe(
      'pass',
    );
    expect(report.stages.find((s) => s.name === 'deliver')?.status).toBe(
      'pass',
    );
    expect(report.additionalContext).toContain('review it');
  }, 90_000);

  it('FAILs bounded (does not hang) when --trigger-cmd never exits, honoring --timeout-ms (issue #416: execSync needs a timeout)', () => {
    const ws = path.join(tempDir, 'trigger-cmd-timeout');
    mkdirSync(ws, { recursive: true });
    const watched = path.join(ws, 'watched.txt');
    writeMonitor(
      ws,
      'cmd-watch-timeout',
      `name: Cmd watch timeout\nwatch:\n  type: command-poll\n  command:\n    - cat\n    - ${JSON.stringify(watched)}\n  interval: '1s'\nurgency: normal`,
    );
    writeFileSync(watched, 'baseline contents\n', 'utf-8');

    // Without an execSync timeout, `sleep 60` would block the whole `verify`
    // process for a minute regardless of any other budget. The 15s vitest
    // timeout on this test is itself part of the proof: pre-fix, this test
    // hangs past that timeout instead of failing fast.
    const result = run(
      [
        'verify',
        'cmd-watch-timeout',
        '--workspace',
        ws,
        '--trigger-cmd',
        'sleep 60',
        '--timeout-ms',
        '1000',
        '--format',
        'json',
      ],
      ws,
    );
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      failure: { kind: string; message: string } | null;
      stages: { name: string; status: string }[];
    };
    expect(report.ok).toBe(false);
    expect(report.failure?.kind).toBe('setup');
    expect(report.failure?.message).toContain('timed out');
    expect(report.stages.find((s) => s.name === 'trigger')?.status).toBe(
      'fail',
    );
  }, 15_000);

  it('the --manual budget-exceeded FAIL names the --trigger-cmd decoupled mode and the workaround (issue #413 AC3)', () => {
    const ws = path.join(tempDir, 'manual-hint');
    mkdirSync(ws, { recursive: true });
    writeMonitor(
      ws,
      'm',
      `name: M\nwatch:\n  type: file-fingerprint\n  globs:\n    - '*.md'\n  cwd: ${JSON.stringify(ws)}\n  interval: '1s'\nurgency: normal`,
    );
    writeFileSync(path.join(ws, 'readme.md'), 'hello', 'utf-8');

    // --manual with no out-of-band change → budget-exceeded. The FAIL message
    // must now point a stuck (call-and-return) caller at --trigger-cmd and the
    // background workaround, not a bare "did you make a change?".
    const result = run(
      [
        'verify',
        'm',
        '--workspace',
        ws,
        '--manual',
        '--timeout-ms',
        '2000',
        '--format',
        'json',
      ],
      ws,
    );
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      failure: { kind: string; message: string } | null;
    };
    expect(report.ok).toBe(false);
    expect(report.failure?.kind).toBe('budget-exceeded');
    expect(report.failure?.message).toContain('--trigger-cmd');
    expect(report.failure?.message).toContain('stdin');
  }, 60_000);

  it('rejects --manual together with --trigger-cmd (mutually exclusive)', () => {
    const ws = path.join(tempDir, 'both-flags');
    mkdirSync(ws, { recursive: true });
    writeMonitor(
      ws,
      'm',
      `name: M\nwatch:\n  type: file-fingerprint\n  globs:\n    - '*.md'\n  cwd: ${JSON.stringify(ws)}`,
    );

    const result = run(
      ['verify', 'm', '--workspace', ws, '--manual', '--trigger-cmd', 'true'],
      ws,
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('either --manual or --trigger-cmd');
  });

  it('errors clearly when the named monitor does not exist (setup)', () => {
    const ws = path.join(tempDir, 'missing');
    mkdirSync(ws, { recursive: true });
    writeMonitor(
      ws,
      'present',
      `name: Present\nwatch:\n  type: file-fingerprint\n  globs:\n    - '*.md'\n  cwd: ${JSON.stringify(ws)}`,
    );

    const result = run(['verify', 'absent', '--workspace', ws], ws);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Monitor "absent" not found');
    expect(result.stderr).toContain('present');
  });

  it('lists the choices when no monitor id is given and several exist (setup)', () => {
    const ws = path.join(tempDir, 'ambiguous');
    mkdirSync(ws, { recursive: true });
    writeMonitor(
      ws,
      'one',
      `watch:\n  type: file-fingerprint\n  globs:\n    - '*.md'`,
    );
    writeMonitor(
      ws,
      'two',
      `watch:\n  type: file-fingerprint\n  globs:\n    - '*.txt'`,
    );

    const result = run(['verify', '--workspace', ws], ws);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Multiple monitors found');
    expect(result.stderr).toContain('one');
    expect(result.stderr).toContain('two');
  });
});

/**
 * Issue #407: `verify --use-workspace-daemon` targets the persistent workspace
 * daemon and leaves it running, so — unlike the isolated default — its own
 * scratch trigger file lives on the daemon's watched tree. Pre-fix, verify's
 * teardown DELETED that scratch file, the daemon observed the deletion as a real
 * change, and a later session's `hook deliver`/`events list` saw a spurious
 * `File deleted: …/agentmonitors-verify-….md` FIRST, ahead of the user's real
 * change. The fix retracts every event verify's own scratch file produced
 * (create AND delete), scoped to that synthetic path only.
 *
 * This test drives the REAL failure shape: a persistent daemon, a lead session
 * open across the whole run (so verify's scratch events project into it), then
 * an assertion that after the run no event references the scratch path — while a
 * genuine change made afterward IS still delivered (no over-suppression).
 */
describe('agentmonitors verify --use-workspace-daemon (issues #407/#418)', () => {
  let tempDir: string;

  const CLI = ['node', CLI_PATH] as const;

  /** Run a CLI command with the given socket/db env against a workspace daemon. */
  function runWs(
    args: string[],
    cwd: string,
    env: Record<string, string>,
  ): RunResult {
    const opts: ExecFileSyncOptions = { encoding: 'utf-8', env, cwd };
    try {
      const stdout = execFileSync(CLI[0], [CLI[1], ...args], opts) as string;
      return { stdout, stderr: '', exitCode: 0 };
    } catch (err) {
      const e = err as { stdout: string; stderr: string; status: number };
      return {
        stdout: (e.stdout ?? '') as string,
        stderr: (e.stderr ?? '') as string,
        exitCode: e.status ?? 1,
      };
    }
  }

  /** {@link runWs} without blocking the event loop (for in-process relays). */
  function runWsAsync(
    args: string[],
    cwd: string,
    env: Record<string, string>,
    { nodeArgs = [], timeout }: { nodeArgs?: string[]; timeout?: number } = {},
  ): Promise<RunResult> {
    return new Promise((resolve) => {
      execFile(
        CLI[0],
        [...nodeArgs, CLI[1], ...args],
        { encoding: 'utf-8', env, cwd, timeout },
        (error, stdout, stderr) => {
          const status = (error as { code?: unknown } | null)?.code;
          resolve({
            stdout,
            stderr,
            exitCode: error ? (typeof status === 'number' ? status : 1) : 0,
          });
        },
      );
    });
  }

  beforeAll(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'verify-ws-'));
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each([
    {
      scenario: 'a daemon with a 120s wake interval',
      legacy: false,
      pollMs: 120_000,
      daemonSettings: "cadence:\n  interval: '240s'",
      expectedBudgetSeconds: 780,
    },
    {
      scenario: 'an older daemon without timing metadata',
      legacy: true,
      pollMs: 1_000,
      daemonSettings: "cadence:\n  interval: '5m'",
      expectedBudgetSeconds: 675,
    },
    {
      scenario: 'a daemon with a 90s debounce absent from the local definition',
      legacy: false,
      pollMs: 1_000,
      daemonSettings:
        "cadence:\n  interval: '10s'\nnotify:\n  strategy: debounce\n  settle-for: '90s'",
      expectedBudgetSeconds: 675,
    },
    {
      scenario: 'a daemon with a slow API baseline',
      legacy: false,
      pollMs: 1_000,
      daemonSettings: "cadence:\n  interval: '1s'",
      baselineDelayMs: 11_000,
    },
    {
      scenario: 'a daemon with a slow trigger command',
      legacy: false,
      pollMs: 1_000,
      daemonSettings: "cadence:\n  interval: '1s'",
      triggerCmd: 'sleep 12 && printf changed >> watched.md',
    },
  ])(
    'waits for a real observation from $scenario',
    async ({
      legacy,
      pollMs,
      daemonSettings,
      expectedBudgetSeconds,
      baselineDelayMs,
      triggerCmd = 'printf changed >> watched.md',
    }) => {
      const ws = mkdtempSync(path.join(tempDir, 'timing-'));
      const socketDir = mkdtempSync(path.join(tmpdir(), 'amt-'));
      const socketPath = path.join(socketDir, 'd.sock');
      const legacySocket = path.join(socketDir, 'old.sock');
      const daemonEnv = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        AGENTMONITORS_SOCKET: socketPath,
        AGENTMONITORS_DB: path.join(socketDir, 'verify.db'),
      };
      const nodeArgs: string[] = [];
      if (expectedBudgetSeconds !== undefined) {
        // Accelerate the cadence scenarios. The slow baseline and trigger
        // cases use real time for the HTTP response and subprocess timeout.
        const preload = path.join(ws, 'clock.cjs');
        writeFileSync(
          preload,
          `
const RealDate = Date;
const epoch = ${String(Date.now())};
const now = () => epoch + (RealDate.now() - epoch) * 20;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [now()])); }
  static now() { return now(); }
};
const scheduleTimeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, ms, ...args) =>
  scheduleTimeout(callback, Math.max(1, ms / 20), ...args);
`,
        );
        nodeArgs.push('--require', preload);
      }
      const id = 'docs-watch';
      const daemonRoot = path.join(ws, 'serving-daemon');
      const watchedFile = path.join(ws, 'watched.md');
      writeFileSync(watchedFile, 'baseline');

      let daemon: ChildProcess | undefined;
      let relay: net.Server | undefined;
      let baselineServer: HttpServer | undefined;
      let baselineTimer: NodeJS.Timeout | undefined;
      let legacyTimingRequests = 0;
      try {
        let watch = "watch:\n  type: file-fingerprint\n  globs: ['watched.md']";
        if (baselineDelayMs !== undefined) {
          let requestCount = 0;
          baselineServer = createServer((_request, response) => {
            const body = JSON.stringify({
              content: readFileSync(watchedFile, 'utf8'),
            });
            const reply = () => {
              response.setHeader('Content-Type', 'application/json');
              response.end(body);
            };
            if (requestCount++ === 0)
              baselineTimer = setTimeout(reply, baselineDelayMs);
            else reply();
          });
          baselineServer.listen(0, '127.0.0.1');
          await once(baselineServer, 'listening');
          const address = baselineServer.address();
          if (!address || typeof address === 'string')
            throw new Error('Expected a TCP port');
          watch = `watch:\n  type: api-poll\n  url: http://127.0.0.1:${String(address.port)}/`;
        }
        writeMonitor(ws, id, watch);
        // The serving definition can set a different cadence or notify policy.
        writeMonitor(daemonRoot, id, `${watch}\n${daemonSettings}`);
        expect(runWs(['init', '--enable-only'], ws, daemonEnv).exitCode).toBe(
          0,
        );
        if (legacy) {
          relay = net.createServer((client) => {
            client.on('error', () => undefined);
            client.setEncoding('utf8');
            let pending = '';
            client.on('data', (chunk: string) => {
              pending += chunk;
              const newline = pending.indexOf('\n');
              if (newline < 0) return;
              client.removeAllListeners('data');
              const line = pending.slice(0, newline + 1);
              if (
                (JSON.parse(line) as { method: string }).method ===
                'verify.timing'
              ) {
                legacyTimingRequests++;
                client.end(
                  '{"id":"invalid","error":"Invalid JSON request.","code":"unsupported_request"}\n',
                );
                return;
              }
              const upstream = net.createConnection(socketPath);
              upstream.on('error', () => client.destroy());
              upstream.on('connect', () => upstream.write(line));
              upstream.pipe(client);
            });
          });
          relay.listen(legacySocket);
          await once(relay, 'listening');
        }

        daemon = spawn(
          CLI[0],
          [
            ...nodeArgs,
            CLI[1],
            'daemon',
            'run',
            path.join(daemonRoot, '.claude', 'monitors'),
            '--workspace',
            ws,
            '--poll-ms',
            String(pollMs),
            '--reap-after-ms',
            '0',
          ],
          { cwd: ws, env: daemonEnv, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let output = '';
        daemon.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
          output += chunk;
        });
        daemon.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
          output += chunk;
        });
        const bootDeadline = Date.now() + 10_000;
        while (
          !output.includes('AgentMon daemon listening') &&
          daemon.exitCode === null &&
          Date.now() < bootDeadline
        ) {
          await delay(20);
        }
        expect(output).toContain('AgentMon daemon listening');

        const result = await runWsAsync(
          [
            'verify',
            id,
            '--workspace',
            ws,
            '--use-workspace-daemon',
            '--format',
            'json',
            '--trigger-cmd',
            triggerCmd,
          ],
          ws,
          {
            ...daemonEnv,
            AGENTMONITORS_SOCKET: legacy ? legacySocket : socketPath,
          },
          { nodeArgs, timeout: 35_000 },
        );
        await assertVerifySucceeded(result, () =>
          listObservationHistoryClient(
            { monitorId: id, workspacePath: ws, limit: 10 },
            socketPath,
          ),
        );
        if (expectedBudgetSeconds !== undefined) {
          expect(result.stderr).toContain(
            `/ ~${String(expectedBudgetSeconds)}s`,
          );
        }
        expect(legacyTimingRequests).toBe(legacy ? 1 : 0);
      } finally {
        if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
          const exit = once(daemon, 'exit');
          daemon.kill('SIGTERM');
          await exit;
        }
        if (relay)
          await new Promise<void>((resolve) => relay.close(() => resolve()));
        clearTimeout(baselineTimer);
        if (baselineServer) {
          const server = baselineServer;
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
        rmSync(socketDir, { recursive: true, force: true });
      }
    },
    45_000,
  );

  it.each([
    { glob: '*.md', realFile: 'readme.md', prefix: '' },
    // A prefixed name must be owned and cleaned up like a bare one (#839).
    { glob: 'foo-*.md', realFile: 'foo-readme.md', prefix: 'foo-' },
  ])(
    'leaves NO scratch-file event for a later session under $glob, but still delivers a real change afterward',
    async ({ glob, realFile, prefix }) => {
      // Per-attempt isolation: a unique workspace + socket dir so a retry never
      // collides with a leaked socket/db from a prior attempt.
      const ws = mkdtempSync(path.join(tempDir, 'proof-'));
      // A dedicated short dir for the Unix socket keeps it well under the AF_UNIX
      // ~104-char path limit regardless of the OS temp root's depth.
      const socketDir = mkdtempSync(path.join(tmpdir(), 'amw-'));
      // Pin BOTH the socket and db so the spawned daemon and every CLI call —
      // including verify's `--use-workspace-daemon` resolution — agree on one
      // persistent daemon we control and tear down.
      const env: Record<string, string> = {
        ...(Object.fromEntries(
          Object.entries(process.env).filter(([, v]) => v !== undefined),
        ) as Record<string, string>),
        AGENTMONITORS_SOCKET: path.join(socketDir, 'd.sock'),
        AGENTMONITORS_DB: path.join(socketDir, 'verify.db'),
      };

      // Enable the workspace so `--use-workspace-daemon` targets its daemon.
      expect(runWs(['init', '--enable-only'], ws, env).exitCode).toBe(0);
      // A normal-urgency 1s file-fingerprint monitor: fast, and delivery via the
      // post-compact recap avoids the 15s high-urgency claim-settle window.
      writeMonitor(
        ws,
        'docs-watch',
        `name: Docs watch\nwatch:\n  type: file-fingerprint\n  globs:\n    - '${glob}'\n  cwd: ${JSON.stringify(ws)}\n  interval: '1s'\nurgency: normal`,
      );
      writeFileSync(path.join(ws, realFile), 'hello', 'utf-8');

      const monitorsDir = path.join(ws, '.claude', 'monitors');
      // Start the persistent workspace daemon ourselves so a lead session can be
      // open BEFORE verify's scratch events materialize (the real pollution shape)
      // and so we control teardown. --reap-after-ms 0 keeps our session alive.
      const daemon: ChildProcess = spawn(
        CLI[0],
        [
          CLI[1],
          'daemon',
          'run',
          monitorsDir,
          '--workspace',
          ws,
          '--poll-ms',
          '500',
          '--reap-after-ms',
          '0',
        ],
        { cwd: ws, env, stdio: ['ignore', 'pipe', 'pipe'] },
      );

      try {
        let dstdout = '';
        let dstderr = '';
        daemon.stdout?.setEncoding('utf-8');
        daemon.stderr?.setEncoding('utf-8');
        daemon.stdout?.on('data', (c: string) => (dstdout += c));
        daemon.stderr?.on('data', (c: string) => (dstderr += c));
        const bootDeadline = Date.now() + 15_000;
        while (
          Date.now() < bootDeadline &&
          !dstdout.includes('AgentMon daemon listening')
        ) {
          if (daemon.exitCode !== null) {
            throw new Error(
              `daemon exited early (${String(daemon.exitCode)}).\n${dstdout}\n${dstderr}`,
            );
          }
          await delay(100);
        }
        expect(dstdout).toContain('AgentMon daemon listening');

        // A lead session open for the whole run — verify's scratch create/delete
        // events project into it, exactly as a user's session would receive them.
        const sessionResult = runWs(
          [
            'session',
            'open',
            '--host-session-id',
            'user-session',
            '--workspace',
            ws,
            '--format',
            'id',
          ],
          ws,
          env,
        );
        expect(sessionResult.exitCode).toBe(0);
        const sessionId = sessionResult.stdout.trim();
        expect(sessionId).toBeTruthy();

        // Run verify against the running workspace daemon (reused, not re-spawned).
        const verifyResult = runWs(
          [
            'verify',
            'docs-watch',
            '--use-workspace-daemon',
            '--workspace',
            ws,
            '--format',
            'json',
          ],
          ws,
          env,
        );
        const verifyReport = JSON.parse(verifyResult.stdout) as {
          ok: boolean;
          stages: { name: string; status: string }[];
        };
        expect(
          verifyReport.ok,
          `${verifyResult.stdout}\n${verifyResult.stderr}`,
        ).toBe(true);
        expect(verifyResult.exitCode).toBe(0);
        // The scratch file itself is gone from disk (unchanged cleanup contract).
        expect(scratchFiles(ws)).toHaveLength(0);

        // ── Criterion 1 & 4: no scratch-file event survives for the session ────
        // Retraction deletes the shared `monitor_events` rows, so ALL views (not
        // just --unread) are clean. Pre-fix, this listing contained a
        // `File deleted: …/agentmonitors-verify-….md` (and a create) event.
        const afterVerify = runWs(
          ['events', 'list', '--session', sessionId, '--format', 'json'],
          ws,
          env,
        );
        expect(afterVerify.exitCode).toBe(0);
        expect(afterVerify.stdout).not.toContain('agentmonitors-verify-');
        const eventsAfterVerify = JSON.parse(afterVerify.stdout) as unknown[];
        expect(eventsAfterVerify).toHaveLength(0);

        // ── Non-over-suppression: a REAL change afterward IS still delivered ───
        appendFileSync(path.join(ws, realFile), '\na genuine edit\n', 'utf-8');
        let realDelivered = false;
        const realDeadline = Date.now() + 20_000;
        while (Date.now() < realDeadline) {
          const unread = runWs(
            [
              'events',
              'list',
              '--session',
              sessionId,
              '--unread',
              '--format',
              'json',
            ],
            ws,
            env,
          );
          if (unread.exitCode === 0 && unread.stdout.includes(realFile)) {
            // The real change is delivered, and STILL no scratch artifact rode in.
            expect(unread.stdout).not.toContain('agentmonitors-verify-');
            realDelivered = true;
            break;
          }
          await delay(400);
        }
        expect(realDelivered).toBe(true);
        // The later ticks did not bring back the verify session's hook state.
        expect(
          readdirSync(path.join(ws, '.agentmonitors', 'sessions')),
        ).toEqual(['user-session']);

        // The run owned its artifact durably and requested its cleanup (#562):
        // exactly one record, keyed by the run token the scratch name carries.
        const artifacts = verifyArtifactsIn(env['AGENTMONITORS_DB']);
        expect(artifacts).toHaveLength(1);
        const [artifact] = artifacts;
        expect(artifact).toMatchObject({
          monitorId: 'docs-watch',
          cleanupCause: 'owner-request',
        });
        expect(path.basename(artifact?.objectKey ?? '')).toBe(
          `${prefix}agentmonitors-verify-${artifact?.runId ?? ''}.md`,
        );
      } finally {
        // Tear the daemon down within the test so a retry starts clean.
        runWs(['daemon', 'stop'], ws, env);
        if (daemon.exitCode === null) {
          daemon.kill('SIGTERM');
          await new Promise<void>((resolve) => {
            const t = globalThis.setTimeout(() => {
              daemon.kill('SIGKILL');
              resolve();
            }, 3_000);
            daemon.once('exit', () => {
              globalThis.clearTimeout(t);
              resolve();
            });
          });
        }
        rmSync(socketDir, { recursive: true, force: true });
      }
    },
    90_000,
  );

  it.each([
    {
      scenario:
        'falls back to the legacy cleanup against a daemon that predates artifact ownership',
      glob: '*.md',
      refusal: 'unsupported_request',
      expectedMessage: undefined,
    },
    {
      // That daemon's `events.suppressObject` rejects a prefixed key, so
      // writing the file would leak its events into lead sessions (#839).
      scenario:
        'fails before writing against a pre-ownership daemon that could not clean up a prefixed name',
      glob: 'foo-*.md',
      refusal: 'unsupported_request',
      expectedMessage: /started by an older agentmonitors.*daemon stop/,
    },
    {
      scenario:
        'says to restart a daemon that has ownership but refuses a prefixed name',
      glob: 'foo-*.md',
      refusal: 'invalid_request',
      expectedMessage: /refused to register.*daemon stop/,
    },
  ])(
    '$scenario, leaving no scratch event',
    async ({ glob, refusal, expectedMessage }) => {
      // Version skew: a current CLI talking to a daemon built before durable
      // verify-artifact ownership existed. The relay answers the ownership
      // registration exactly as such a daemon does (`unsupported_request`) and
      // forwards every other request to a real daemon, so the run takes the
      // legacy cleanup path end to end.
      const ws = mkdtempSync(path.join(tempDir, 'skew-'));
      const socketDir = mkdtempSync(path.join(tmpdir(), 'ams-'));
      const baseEnv = Object.fromEntries(
        Object.entries(process.env).filter(([, v]) => v !== undefined),
      ) as Record<string, string>;
      const daemonSocket = path.join(socketDir, 'd.sock');
      const relaySocket = path.join(socketDir, 'r.sock');
      const daemonEnv: Record<string, string> = {
        ...baseEnv,
        AGENTMONITORS_SOCKET: daemonSocket,
        AGENTMONITORS_DB: path.join(socketDir, 'verify.db'),
      };
      const env: Record<string, string> = {
        ...daemonEnv,
        AGENTMONITORS_SOCKET: relaySocket,
      };

      // The relay runs in this test process, so every CLI call routed through it
      // must leave the event loop free (execFileSync would deadlock the relay).
      const refusedMethods: string[] = [];
      const relay = net.createServer((client) => {
        let pending = '';
        client.on('error', () => undefined);
        client.on('data', (chunk) => {
          pending += chunk.toString('utf-8');
          const newline = pending.indexOf('\n');
          if (newline === -1) return;
          const line = pending.slice(0, newline + 1);
          client.removeAllListeners('data');
          const request = JSON.parse(line) as {
            id: string;
            method: string;
            params?: { objectKey?: string };
          };
          // An older daemon's by-key predicate is anchored at the basename start.
          const rejectsKey =
            request.method === 'events.suppressObject' &&
            !path
              .basename(request.params?.objectKey ?? '')
              .startsWith('agentmonitors-verify-');
          if (rejectsKey) {
            client.end(
              `${JSON.stringify({ id: request.id, error: 'objectKey must be a verify scratch path' })}\n`,
            );
            return;
          }
          // Nor does it say that it leaves a removed hook-state directory alone.
          if (request.method === 'ping') {
            client.end(
              `${JSON.stringify({ id: request.id, result: { ok: true, protocol: 1 } })}\n`,
            );
            return;
          }
          if (request.method === 'verifyArtifacts.register') {
            refusedMethods.push(request.method);
            client.end(
              `${JSON.stringify({
                id: request.id,
                error:
                  refusal === 'unsupported_request'
                    ? `Unknown method: ${request.method}`
                    : 'objectKey must be a verify scratch path',
                code: refusal,
              })}\n`,
            );
            return;
          }
          const upstream = net.createConnection(daemonSocket);
          upstream.on('error', () => client.destroy());
          upstream.on('connect', () => upstream.write(line));
          upstream.pipe(client);
        });
      });
      await new Promise<void>((resolve) => relay.listen(relaySocket, resolve));

      expect(
        (await runWsAsync(['init', '--enable-only'], ws, env)).exitCode,
      ).toBe(0);
      writeMonitor(
        ws,
        'docs-watch',
        `name: Docs watch\nwatch:\n  type: file-fingerprint\n  globs:\n    - '${glob}'\n  cwd: ${JSON.stringify(ws)}\n  interval: '1s'\nurgency: normal`,
      );
      writeFileSync(path.join(ws, 'readme.md'), 'hello', 'utf-8');

      const daemon: ChildProcess = spawn(
        CLI[0],
        [
          CLI[1],
          'daemon',
          'run',
          path.join(ws, '.claude', 'monitors'),
          '--workspace',
          ws,
          '--poll-ms',
          '500',
          '--reap-after-ms',
          '0',
        ],
        { cwd: ws, env: daemonEnv, stdio: ['ignore', 'pipe', 'pipe'] },
      );

      try {
        let dstdout = '';
        let dstderr = '';
        daemon.stdout?.setEncoding('utf-8');
        daemon.stderr?.setEncoding('utf-8');
        daemon.stdout?.on('data', (c: string) => (dstdout += c));
        daemon.stderr?.on('data', (c: string) => (dstderr += c));
        const bootDeadline = Date.now() + 15_000;
        while (
          Date.now() < bootDeadline &&
          !dstdout.includes('AgentMon daemon listening')
        ) {
          if (daemon.exitCode !== null) {
            throw new Error(
              `daemon exited early (${String(daemon.exitCode)}).\n${dstdout}\n${dstderr}`,
            );
          }
          await delay(100);
        }
        expect(dstdout).toContain('AgentMon daemon listening');

        const sessionResult = await runWsAsync(
          [
            'session',
            'open',
            '--host-session-id',
            'user-session',
            '--workspace',
            ws,
            '--format',
            'id',
          ],
          ws,
          env,
        );
        expect(sessionResult.exitCode, sessionResult.stderr).toBe(0);
        const sessionId = sessionResult.stdout.trim();

        const verifyResult = await runWsAsync(
          [
            'verify',
            'docs-watch',
            '--use-workspace-daemon',
            '--workspace',
            ws,
            '--format',
            'json',
          ],
          ws,
          env,
        );
        const verifyReport = JSON.parse(verifyResult.stdout) as {
          ok: boolean;
          failure: { kind: string; message: string } | null;
        };
        const output = `${verifyResult.stdout}\n${verifyResult.stderr}`;
        expect(verifyReport.ok, output).toBe(expectedMessage === undefined);
        expect(verifyResult.exitCode).toBe(
          expectedMessage === undefined ? 0 : 1,
        );
        if (expectedMessage !== undefined) {
          expect(verifyReport.failure?.kind).toBe('setup');
          expect(verifyReport.failure?.message).toMatch(expectedMessage);
        }
        // The run did ask for ownership and was refused.
        expect(refusedMethods).toEqual(['verifyArtifacts.register']);
        expect(scratchFiles(ws)).toHaveLength(0);
        // Its ticks would fail if the directory vanished, so it stays (#852).
        expect(
          readdirSync(path.join(ws, '.agentmonitors', 'sessions')).filter(
            (name) => name.startsWith('agentmonitors-verify-'),
          ),
        ).toHaveLength(1);

        const afterVerify = await runWsAsync(
          ['events', 'list', '--session', sessionId, '--format', 'json'],
          ws,
          env,
        );
        expect(afterVerify.exitCode).toBe(0);
        expect(afterVerify.stdout).not.toContain('agentmonitors-verify-');
        expect(JSON.parse(afterVerify.stdout) as unknown[]).toHaveLength(0);
        // No ownership record exists: the refused registration wrote nothing.
        expect(verifyArtifactsIn(daemonEnv['AGENTMONITORS_DB'])).toHaveLength(
          0,
        );
      } finally {
        runWs(['daemon', 'stop'], ws, daemonEnv);
        if (daemon.exitCode === null) {
          daemon.kill('SIGTERM');
          await new Promise<void>((resolve) => {
            const t = globalThis.setTimeout(() => {
              daemon.kill('SIGKILL');
              resolve();
            }, 3_000);
            daemon.once('exit', () => {
              globalThis.clearTimeout(t);
              resolve();
            });
          });
        }
        await new Promise<void>((resolve) => relay.close(() => resolve()));
        rmSync(socketDir, { recursive: true, force: true });
      }
    },
    90_000,
  );

  it('keeps the session directory when closing it fails, and passes without the ordinary-turn sample (#852)', async () => {
    const ws = mkdtempSync(path.join(tempDir, 'close-fails-'));
    const socketDir = mkdtempSync(path.join(tmpdir(), 'amc-'));
    const daemonSocket = path.join(socketDir, 'd.sock');
    const daemonEnv: Record<string, string> = {
      ...(Object.fromEntries(
        Object.entries(process.env).filter(([, value]) => value !== undefined),
      ) as Record<string, string>),
      AGENTMONITORS_SOCKET: daemonSocket,
      AGENTMONITORS_DB: path.join(socketDir, 'verify.db'),
    };
    const env = {
      ...daemonEnv,
      AGENTMONITORS_SOCKET: path.join(socketDir, 'r.sock'),
    };
    const failed: string[] = [];
    const relay = net.createServer((client) => {
      let pending = '';
      client.on('error', () => undefined);
      client.on('data', (chunk) => {
        pending += chunk.toString('utf-8');
        const newline = pending.indexOf('\n');
        if (newline === -1) return;
        const line = pending.slice(0, newline + 1);
        client.removeAllListeners('data');
        const request = JSON.parse(line) as {
          id: string;
          method: string;
          params?: { lifecycle?: string };
        };
        if (
          request.method === 'session.close' ||
          (request.method === 'hook.reserve' &&
            request.params?.lifecycle === 'turn-interruptible')
        ) {
          failed.push(request.method);
          client.end(
            `${JSON.stringify({ id: request.id, error: 'injected failure' })}\n`,
          );
          return;
        }
        const upstream = net.createConnection(daemonSocket);
        upstream.on('error', () => client.destroy());
        upstream.on('connect', () => upstream.write(line));
        upstream.pipe(client);
      });
    });
    await new Promise<void>((resolve) =>
      relay.listen(env.AGENTMONITORS_SOCKET, resolve),
    );
    writeMonitor(
      ws,
      'm',
      `name: M\nwatch:\n  type: file-fingerprint\n  globs:\n    - '*.txt'\n  interval: '1s'\nurgency: normal`,
    );
    const daemon = spawn(
      CLI[0],
      [
        CLI[1],
        'daemon',
        'run',
        path.join(ws, '.claude', 'monitors'),
        '--workspace',
        ws,
        '--poll-ms',
        '500',
        '--reap-after-ms',
        '0',
      ],
      { cwd: ws, env: daemonEnv, stdio: 'ignore' },
    );
    try {
      const bootDeadline = Date.now() + 15_000;
      while (
        runWs(['daemon', 'status'], ws, daemonEnv).exitCode !== 0 &&
        Date.now() < bootDeadline
      ) {
        await delay(100);
      }

      const result = await runWsAsync(
        [
          'verify',
          'm',
          '--use-workspace-daemon',
          '--workspace',
          ws,
          '--format',
          'json',
        ],
        ws,
        env,
      );

      expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(failed).toEqual(['hook.reserve', 'session.close']);
      const report = JSON.parse(result.stdout) as {
        ordinaryTurnContext: string | null;
        stages: { name: string; detail: string }[];
      };
      expect(report.ordinaryTurnContext).toBeNull();
      expect(report.stages.at(-1)?.detail).toContain(
        'ordinary-turn sample not captured',
      );
      expect(
        readdirSync(path.join(ws, '.agentmonitors', 'sessions')),
      ).toHaveLength(1);
    } finally {
      runWs(['daemon', 'stop'], ws, daemonEnv);
      if (daemon.exitCode === null) daemon.kill('SIGKILL');
      await new Promise<void>((resolve) => relay.close(() => resolve()));
      rmSync(socketDir, { recursive: true, force: true });
    }
  }, 90_000);

  it('keeps a real daemon observation recorded before the trigger command finishes', async () => {
    const ws = mkdtempSync(path.join(tempDir, 'boundary-'));
    const socketDir = mkdtempSync(path.join(tmpdir(), 'amb-'));
    const dbPath = path.join(socketDir, 'verify.db');
    const env: Record<string, string> = {
      ...(Object.fromEntries(
        Object.entries(process.env).filter(([, value]) => value !== undefined),
      ) as Record<string, string>),
      AGENTMONITORS_SOCKET: path.join(socketDir, 'd.sock'),
      AGENTMONITORS_DB: dbPath,
    };
    expect(runWs(['init', '--enable-only'], ws, env).exitCode).toBe(0);
    const watched = path.join(ws, 'watched.txt');
    writeFileSync(watched, 'baseline contents');
    writeMonitor(
      ws,
      'boundary-watch',
      `watch:\n  type: command-poll\n  command:\n    - cat\n    - ${JSON.stringify(watched)}\n  interval: '1s'\nurgency: normal`,
    );
    const evidencePath = path.join(ws, 'boundary-evidence.json');
    const scriptPath = path.join(ws, 'trigger.cjs');
    const sqliteModule = createRequire(import.meta.url).resolve(
      'better-sqlite3',
    );
    // This owned trigger waits for the actual durable daemon history row before
    // completing. The test therefore does not depend on a lucky wall-clock phase
    // or infer persistence from a source-side marker/timeout.
    writeFileSync(
      scriptPath,
      `
      const fs = require('node:fs');
      const Database = require(${JSON.stringify(sqliteModule)});
      const db = new Database(${JSON.stringify(dbPath)}, { readonly: true });
      const route = ['boundary-watch', ${JSON.stringify(ws)}];
      const latest = db.prepare('SELECT id FROM observation_history WHERE monitor_id = ? AND workspace_path = ? ORDER BY id DESC LIMIT 1').get(...route);
      const query = db.prepare("SELECT id, created_at FROM observation_history WHERE monitor_id = ? AND workspace_path = ? AND id > ? AND result = 'triggered' ORDER BY id DESC LIMIT 1");
      const startedAt = Date.now();
      fs.writeFileSync(${JSON.stringify(watched)}, 'changed by bounded trigger');
      let recorded;
      while (Date.now() - startedAt < 10000) {
        recorded = query.get(...route, latest.id);
        if (recorded) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      if (!recorded) throw new Error('Daemon did not persist the triggered observation');
      const evidence = { beforeId: latest.id, triggeredId: recorded.id, persistedAtMs: recorded.created_at * 1000, completedAt: Date.now() };
      fs.writeFileSync(${JSON.stringify(evidencePath)}, JSON.stringify(evidence));
      db.close();
    `,
    );
    const daemon = spawn(
      CLI[0],
      [
        CLI[1],
        'daemon',
        'run',
        path.join(ws, '.claude', 'monitors'),
        '--workspace',
        ws,
        '--poll-ms',
        '100',
        '--reap-after-ms',
        '0',
      ],
      { cwd: ws, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    daemon.stdout?.setEncoding('utf8');
    daemon.stderr?.setEncoding('utf8');
    daemon.stdout?.on('data', (chunk: string) => {
      output += chunk;
    });
    daemon.stderr?.on('data', (chunk: string) => {
      output += chunk;
    });
    try {
      const deadline = Date.now() + 15000;
      while (
        !output.includes('AgentMon daemon listening') &&
        Date.now() < deadline &&
        daemon.exitCode === null
      )
        await delay(50);
      expect(output).toContain('AgentMon daemon listening');
      const command = `node '${scriptPath.replaceAll("'", "'\\''")}'`;
      const result = runWs(
        [
          'verify',
          'boundary-watch',
          '--use-workspace-daemon',
          '--workspace',
          ws,
          '--trigger-cmd',
          command,
          '--timeout-ms',
          '8000',
          '--format',
          'json',
        ],
        ws,
        env,
      );
      const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as {
        beforeId: string;
        triggeredId: string;
        persistedAtMs: number;
        completedAt: number;
      };
      expect(evidence.triggeredId > evidence.beforeId).toBe(true);
      expect(evidence.persistedAtMs).toBeLessThanOrEqual(evidence.completedAt);
      const report = JSON.parse(result.stdout) as {
        ok: boolean;
        stages: { name: string; status: string }[];
        additionalContext: string | null;
      };
      expect(report.ok, JSON.stringify({ report, evidence })).toBe(true);
      expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(report.stages.find(({ name }) => name === 'observe')?.status).toBe(
        'pass',
      );
      expect(report.additionalContext).toBeTruthy();
    } finally {
      runWs(['daemon', 'stop'], ws, env);
      if (daemon.exitCode === null) {
        daemon.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const timer = globalThis.setTimeout(() => {
            daemon.kill('SIGKILL');
          }, 3000);
          daemon.once('exit', () => {
            globalThis.clearTimeout(timer);
            resolve();
          });
        });
      }
      rmSync(socketDir, { recursive: true, force: true });
    }
  }, 40000);

  // Issue #418 (HIGH): a LITERAL single-file glob whose watched file did not exist
  // is a case verify triggers by creating the REAL watched file — its objectKey is
  // a genuine monitored path, NOT a synthetic scratch key. Cleaning it up with the
  // durable by-KEY tombstone (safe only for synthetic keys) would sweep a LATER
  // genuine event at that same path within the TTL window, silently losing the
  // user's real change. verify must instead retract only its OWN observed event ids
  // (issue #407's id-scoped path), leaving a real create afterward intact. This
  // drives the real failure: run verify against a literal-file monitor, then create
  // the watched file for real and assert that event DOES materialize and survive.
  // Pre-fix, the tombstone at the real path ate it (it never appeared).
  it('a real create at a literal-glob monitor’s path AFTER verify still materializes and survives (no tombstone at a real path)', async () => {
    const ws = mkdtempSync(path.join(tempDir, 'literal-'));
    const socketDir = mkdtempSync(path.join(tmpdir(), 'aml-'));
    const env: Record<string, string> = {
      ...(Object.fromEntries(
        Object.entries(process.env).filter(([, v]) => v !== undefined),
      ) as Record<string, string>),
      AGENTMONITORS_SOCKET: path.join(socketDir, 'd.sock'),
      AGENTMONITORS_DB: path.join(socketDir, 'verify.db'),
    };
    expect(runWs(['init', '--enable-only'], ws, env).exitCode).toBe(0);
    // A LITERAL single-file glob (`watched.txt`, no glob magic) whose file does NOT
    // exist yet: verify's auto-trigger CREATES the real watched file, so its events
    // reference a genuine monitored path.
    writeMonitor(
      ws,
      'file-watch',
      `name: File watch\nwatch:\n  type: file-fingerprint\n  globs:\n    - 'watched.txt'\n  cwd: ${JSON.stringify(ws)}\n  interval: '1s'\nurgency: normal`,
    );

    const monitorsDir = path.join(ws, '.claude', 'monitors');
    const daemon: ChildProcess = spawn(
      CLI[0],
      [
        CLI[1],
        'daemon',
        'run',
        monitorsDir,
        '--workspace',
        ws,
        '--poll-ms',
        '500',
        '--reap-after-ms',
        '0',
      ],
      { cwd: ws, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    try {
      let dstdout = '';
      let dstderr = '';
      daemon.stdout?.setEncoding('utf-8');
      daemon.stderr?.setEncoding('utf-8');
      daemon.stdout?.on('data', (c: string) => (dstdout += c));
      daemon.stderr?.on('data', (c: string) => (dstderr += c));
      const bootDeadline = Date.now() + 15_000;
      while (
        Date.now() < bootDeadline &&
        !dstdout.includes('AgentMon daemon listening')
      ) {
        if (daemon.exitCode !== null) {
          throw new Error(
            `daemon exited early (${String(daemon.exitCode)}).\n${dstdout}\n${dstderr}`,
          );
        }
        await delay(100);
      }
      expect(dstdout).toContain('AgentMon daemon listening');

      const sessionResult = runWs(
        [
          'session',
          'open',
          '--host-session-id',
          'user-session',
          '--workspace',
          ws,
          '--format',
          'id',
        ],
        ws,
        env,
      );
      expect(sessionResult.exitCode).toBe(0);
      const sessionId = sessionResult.stdout.trim();
      expect(sessionId).toBeTruthy();

      // Run verify: it creates `watched.txt`, proves delivery, then cleans up via
      // the id-scoped retract (NOT a tombstone) because the path is real.
      const verifyResult = runWs(
        [
          'verify',
          'file-watch',
          '--use-workspace-daemon',
          '--workspace',
          ws,
          '--format',
          'json',
        ],
        ws,
        env,
      );
      await assertVerifySucceeded(verifyResult, () =>
        listObservationHistoryClient(
          { monitorId: 'file-watch', workspacePath: ws, limit: 10 },
          env['AGENTMONITORS_SOCKET'],
        ),
      );
      // A literal trigger uses the real watched name, not the scratch prefix.
      // Both the file and its synthetic create/delete events must be gone before
      // a later create can serve as evidence of non-suppression.
      const watched = path.join(ws, 'watched.txt');
      expect(existsSync(watched)).toBe(false);
      const afterVerify = runWs(
        ['events', 'list', '--session', sessionId, '--format', 'json'],
        ws,
        env,
      );
      expect(afterVerify.exitCode, afterVerify.stderr).toBe(0);
      expect(JSON.parse(afterVerify.stdout)).toEqual([]);

      // ── The finding: a REAL create at the watched path AFTER verify must be
      // delivered and SURVIVE. Pre-fix, a durable tombstone keyed to this real path
      // swept it on the tick it materialized, so it never appeared. Post-fix there
      // is no tombstone at a real path, so it lands and stays.
      const realContents = 'a genuine change\n';
      writeFileSync(watched, realContents, 'utf-8');
      let realEvent: MonitorEventRecord | undefined;
      const realDeadline = Date.now() + 20_000;
      while (Date.now() < realDeadline && !realEvent) {
        const unread = runWs(
          [
            'events',
            'list',
            '--session',
            sessionId,
            '--unread',
            '--format',
            'json',
          ],
          ws,
          env,
        );
        expect(unread.exitCode, unread.stderr).toBe(0);
        const events = JSON.parse(unread.stdout) as MonitorEventRecord[];
        realEvent = events.find(
          (event) =>
            event.monitorId === 'file-watch' &&
            event.objectKey === watched &&
            event.snapshotText === realContents,
        );
        if (realEvent) break;
        await delay(400);
      }
      expect(
        realEvent,
        'the real file contents must materialize for the lead session',
      ).toBeDefined();
      expect(realEvent?.deliveryState).toBe('unread');

      // Prove survival across completed observations, not elapsed wall time:
      // a loaded daemon may not run any ticks during a fixed sleep.
      const historyQuery = {
        monitorId: 'file-watch',
        workspacePath: ws,
        limit: 10,
      };
      const history = await listObservationHistoryClient(
        historyQuery,
        env['AGENTMONITORS_SOCKET'],
      );
      const frontier = history[0]?.id;
      expect(frontier).toBeDefined();
      const survivalDeadline = Date.now() + 20_000;
      let subsequentObservations = 0;
      while (Date.now() < survivalDeadline && subsequentObservations < 2) {
        const rows = await listObservationHistoryClient(
          historyQuery,
          env['AGENTMONITORS_SOCKET'],
        );
        subsequentObservations = rows.filter(
          (row) => frontier !== undefined && row.id > frontier,
        ).length;
        if (subsequentObservations < 2) await delay(100);
      }
      expect(
        subsequentObservations,
        'daemon must complete two later observations',
      ).toBeGreaterThanOrEqual(2);
      const stillThere = runWs(
        ['events', 'list', '--session', sessionId, '--format', 'json'],
        ws,
        env,
      );
      expect(stillThere.exitCode).toBe(0);
      const surviving = JSON.parse(stillThere.stdout) as MonitorEventRecord[];
      expect(
        surviving.find((event) => event.id === realEvent?.id),
      ).toMatchObject({
        objectKey: watched,
        snapshotText: realContents,
        deliveryState: 'unread',
      });
    } finally {
      runWs(['daemon', 'stop'], ws, env);
      if (daemon.exitCode === null) {
        daemon.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const t = globalThis.setTimeout(() => {
            daemon.kill('SIGKILL');
            resolve();
          }, 3_000);
          daemon.once('exit', () => {
            globalThis.clearTimeout(t);
            resolve();
          });
        });
      }
      rmSync(socketDir, { recursive: true, force: true });
    }
  }, 90_000);

  // Issue #414 criterion 2 (interruption-safety): a `--use-workspace-daemon` run
  // interrupted (e.g. by a command/CI timeout) must NOT leave permanent stray
  // state — no `active` verify session, no dangling scratch event/file. We SIGTERM
  // verify once its throwaway session is open, then assert the workspace converges
  // clean (verify's signal handler tears down + the daemon's backstops finish).
  it('an interrupted run leaves no active verify session and no dangling scratch event/file', async () => {
    const ws = mkdtempSync(path.join(tempDir, 'interrupt-'));
    const socketDir = mkdtempSync(path.join(tmpdir(), 'ami-'));
    const env: Record<string, string> = {
      ...(Object.fromEntries(
        Object.entries(process.env).filter(([, v]) => v !== undefined),
      ) as Record<string, string>),
      AGENTMONITORS_SOCKET: path.join(socketDir, 'd.sock'),
      AGENTMONITORS_DB: path.join(socketDir, 'verify.db'),
    };
    expect(runWs(['init', '--enable-only'], ws, env).exitCode).toBe(0);
    writeMonitor(
      ws,
      'docs-watch',
      `name: Docs watch\nwatch:\n  type: file-fingerprint\n  globs:\n    - '*.md'\n  cwd: ${JSON.stringify(ws)}\n  interval: '1s'\nurgency: normal`,
    );
    writeFileSync(path.join(ws, 'readme.md'), 'hello', 'utf-8');

    const monitorsDir = path.join(ws, '.claude', 'monitors');
    const daemon: ChildProcess = spawn(
      CLI[0],
      [
        CLI[1],
        'daemon',
        'run',
        monitorsDir,
        '--workspace',
        ws,
        '--poll-ms',
        '500',
        '--reap-after-ms',
        '0',
      ],
      { cwd: ws, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    try {
      let dstdout = '';
      daemon.stdout?.setEncoding('utf-8');
      daemon.stdout?.on('data', (c: string) => (dstdout += c));
      const bootDeadline = Date.now() + 15_000;
      while (
        Date.now() < bootDeadline &&
        !dstdout.includes('AgentMon daemon listening')
      ) {
        if (daemon.exitCode !== null) throw new Error('daemon exited early');
        await delay(100);
      }
      expect(dstdout).toContain('AgentMon daemon listening');

      // A persistent lead session that outlives verify, so we can query for any
      // stray scratch event a later session would see (events list is
      // session-scoped) and confirm none survive the interruption.
      const userSession = runWs(
        [
          'session',
          'open',
          '--host-session-id',
          'user-session',
          '--workspace',
          ws,
          '--format',
          'id',
        ],
        ws,
        env,
      );
      expect(userSession.exitCode).toBe(0);
      const userSessionId = userSession.stdout.trim();

      // Spawn verify as a signalable child (not execFileSync).
      const verify: ChildProcess = spawn(
        CLI[0],
        [
          CLI[1],
          'verify',
          'docs-watch',
          '--use-workspace-daemon',
          '--workspace',
          ws,
          '--format',
          'json',
        ],
        { cwd: ws, env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let exited = false;
      verify.once('exit', () => (exited = true));

      // Wait until verify has fired its trigger (the scratch file is on disk and
      // its create event is materializing), then interrupt it mid-run — the exact
      // shape of a timeout-killed run, so the interruption hits with real scratch
      // state present, not before it exists.
      const armedDeadline = Date.now() + 15_000;
      let armed = false;
      while (Date.now() < armedDeadline && !armed && !exited) {
        if (scratchFiles(ws).length > 0) {
          armed = true;
          break;
        }
        await delay(150);
      }
      expect(armed).toBe(true);
      verify.kill('SIGTERM');

      // Wait for verify to exit (its signal handler runs teardown first).
      const exitDeadline = Date.now() + 10_000;
      while (Date.now() < exitDeadline && !exited) await delay(100);
      expect(exited).toBe(true);

      // Converge-clean assertion: no ACTIVE agentmonitors-verify-* session and no
      // scratch event/file survive. Poll a few daemon ticks so the daemon's
      // suppression sweep / reap backstop can finish alongside the signal handler.
      let clean = false;
      const cleanDeadline = Date.now() + 20_000;
      while (Date.now() < cleanDeadline && !clean) {
        const sessions = runWs(
          ['session', 'list', '--format', 'json'],
          ws,
          env,
        );
        const events = runWs(
          ['events', 'list', '--session', userSessionId, '--format', 'json'],
          ws,
          env,
        );
        const parsedSessions = JSON.parse(sessions.stdout) as {
          hostSessionId: string;
          status: string;
        }[];
        const strayActiveVerify = parsedSessions.some(
          (s) =>
            s.hostSessionId.startsWith('agentmonitors-verify-') &&
            s.status === 'active',
        );
        const strayScratchEvent = events.stdout.includes(
          'agentmonitors-verify-',
        );
        if (
          !strayActiveVerify &&
          !strayScratchEvent &&
          scratchFiles(ws).length === 0
        ) {
          clean = true;
          break;
        }
        await delay(500);
      }
      expect(clean).toBe(true);
      // The interrupted run's artifact was registered before creation and has
      // cleanup authority now (#562), so its key stays out of later sessions.
      const artifacts = verifyArtifactsIn(env['AGENTMONITORS_DB']);
      expect(artifacts).toHaveLength(1);
      expect(artifacts[0]?.cleanupRequestedAt).not.toBeNull();
    } finally {
      runWs(['daemon', 'stop'], ws, env);
      if (daemon.exitCode === null) {
        daemon.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const t = globalThis.setTimeout(() => {
            daemon.kill('SIGKILL');
            resolve();
          }, 3_000);
          daemon.once('exit', () => {
            globalThis.clearTimeout(t);
            resolve();
          });
        });
      }
      rmSync(socketDir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe('agentmonitors verify with globs that match no files (#905)', () => {
  interface Report {
    ok: boolean;
    warnings: { id: string; warning: string }[];
  }

  function project(glob: string): string {
    const ws = mkdtempSync(path.join(tmpdir(), 'verify-zero-match-'));
    mkdirSync(path.join(ws, 'src'));
    writeFileSync(path.join(ws, 'src', 'a.ts'), 'a', 'utf-8');
    writeMonitor(
      ws,
      'typo',
      `name: Typo\nwatch:\n  type: file-fingerprint\n  globs:\n    - '${glob}'\n  interval: '1s'\nurgency: normal`,
    );
    return ws;
  }

  it('passes with a warning before the verdict', () => {
    const ws = project('srcc/**/*.ts');
    onTestFinished(() => {
      rmSync(ws, { recursive: true, force: true });
    });

    const result = run(['verify', 'typo', '--workspace', ws], ws);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(
      /^Warning: watch\.globs matched none of the project's files.*scratch file was created only for this test.*\n\nPASS /m,
    );
  });

  it('carries the warning in the JSON warnings array', () => {
    const ws = project('srcc/**/*.ts');
    onTestFinished(() => {
      rmSync(ws, { recursive: true, force: true });
    });

    const result = run(
      ['verify', 'typo', '--workspace', ws, '--format', 'json'],
      ws,
    );

    const report = JSON.parse(result.stdout) as Report;
    expect(report.ok).toBe(true);
    expect(report.warnings).toEqual([
      {
        id: 'typo',
        warning: expect.stringContaining(
          'scratch file was created only for this test',
        ) as string,
      },
    ]);
  });

  it('does not warn when the globs match a file', () => {
    const ws = project('src/**/*.ts');
    onTestFinished(() => {
      rmSync(ws, { recursive: true, force: true });
    });

    const result = run(
      ['verify', 'typo', '--workspace', ws, '--format', 'json'],
      ws,
    );

    const report = JSON.parse(result.stdout) as Report;
    expect(report.ok).toBe(true);
    expect(report.warnings).toEqual([]);
  });

  // A literal path in a missing directory: the trigger's write throws ENOENT.
  it.each(['text', 'json'])(
    'keeps the warning when verify ends in an unexpected error (%s)',
    (format) => {
      const ws = project('config/app.json');
      onTestFinished(() => {
        rmSync(ws, { recursive: true, force: true });
      });

      const result = run(['verify', '--workspace', ws, '--format', format], ws);

      expect(result.exitCode).toBe(1);
      const warning =
        "watch.globs matched none of the project's files when verify started. Check watch.globs, watch.ignore and watch.cwd.";
      if (format === 'text') {
        expect(result.stderr).toContain(`Warning: ${warning}\nError: ENOENT`);
      } else {
        const report = JSON.parse(result.stdout) as Report & { error: string };
        expect(report.error).toContain('ENOENT');
        expect(report.warnings).toEqual([{ id: 'typo', warning }]);
      }
    },
  );

  it('names the resolved monitor when the daemon fails to boot', () => {
    const ws = project('srcc/**/*.ts');
    onTestFinished(() => {
      rmSync(ws, { recursive: true, force: true });
    });
    // Preloaded into every node process: exits only the `daemon run` child.
    const preload = path.join(ws, 'fail-daemon.cjs');
    writeFileSync(
      preload,
      "if (process.argv.includes('daemon')) process.exit(1);\n",
      'utf-8',
    );
    vi.stubEnv('NODE_OPTIONS', `--require ${JSON.stringify(preload)}`);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const result = run(['verify', '--workspace', ws, '--format', 'json'], ws);

    const report = JSON.parse(result.stdout) as Report & { monitorId: string };
    expect(report.monitorId).toBe('typo');
    expect(report.warnings.map((w) => w.id)).toEqual(['typo']);
  });
});
