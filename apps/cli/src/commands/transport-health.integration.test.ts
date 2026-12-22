import {
  execFileSync,
  type ExecFileSyncOptions,
  spawn,
} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeLocalState } from '../local-state.js';
import { callDaemon } from '../daemon-ipc.js';
import { UNREADABLE_HEARTBEAT_REAP_AGE_MS } from '../transport-heartbeat.js';
import { ensurePrivateDir } from '@agentmonitors/core';
import { doctorTestEnv } from '../doctor-environment.test-support.js';

/**
 * Delivery-transport health, driven through the real CLI (issue #425).
 *
 * These live in the SERIAL config (`vitest.serial.config.ts`) rather than in
 * `cli.integration.test.ts`, for the reason that config already documents: they
 * spawn real daemon child processes that must bind a Unix socket, and in the
 * default parallel run — nx running several projects at once, vitest running
 * files in parallel — those children are CPU-starved.
 *
 * Moving `cli.docker.test.ts` to the serial suite was necessary but NOT
 * sufficient to fix this PR's CI hang: with Docker already out of the parallel
 * pool, `pnpm test` still ran past the 30-minute job budget. These five
 * daemon-spawning cases took the parallel file from 31 real daemons to 36, and
 * on CI's constrained runners that was enough to stall a neighbouring test past
 * its timeout. A local run never showed it — an 18-core dev machine absorbs the
 * extra load, and the Docker test that dominates CI's pool does not even run
 * here.
 *
 * @see docs/specs/006-agent-integration.md §12 (transport health)
 * @see docs/specs/005-cli-reference.md §15 (doctor)
 */

const CLI_PATH = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  'dist',
  'index.cjs',
);

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runProcess(
  args: string[],
  env: Record<string, string>,
  cwd?: string,
): RunResult {
  const opts: ExecFileSyncOptions = {
    encoding: 'utf-8',
    env: doctorTestEnv({ ...process.env, ...env }, args),
    cwd,
    // Bounded, unlike the parallel suite's helper: these drive a live daemon,
    // and vitest cannot interrupt a synchronous `execFileSync` — an unbounded
    // one would hang the worker outright instead of failing the test.
    timeout: 60_000,
  };
  try {
    const stdout = execFileSync(
      process.execPath,
      [CLI_PATH, ...args],
      opts,
    ) as string;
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

/** With consistent installations, successful delivery has no failed transport checks. */
function runWithEnv(
  args: string[],
  env: Record<string, string>,
  cwd?: string,
): RunResult {
  const result = runProcess(args, env, cwd);
  if (args[0] === 'doctor' && args.includes('json')) {
    const payload = JSON.parse(result.stdout) as {
      leadSession: boolean;
      deliverable: boolean;
      checks: { name: string; status: string }[];
    };
    if (payload.leadSession && payload.deliverable) {
      expect(
        payload.checks.filter(
          (check) =>
            (check.name.startsWith('transport:') ||
              check.name === 'delivery-verdict') &&
            check.status === 'fail',
        ),
      ).toEqual([]);
    }
  } else if (
    args[0] === 'doctor' &&
    result.stdout.includes('✓ delivery-verdict')
  ) {
    // The text pass glyph represents the same active, deliverable verdict as
    // JSON. Assert against this invocation rather than taking another sample.
    expect(result.stdout).not.toContain('✗ transport:');
    expect(result.stdout).not.toContain('✗ delivery-verdict');
  }
  return result;
}

function runWithStdin(
  args: string[],
  env: Record<string, string>,
  input: string,
  cwd?: string,
): RunResult {
  const opts: ExecFileSyncOptions = {
    encoding: 'utf-8',
    env: { ...process.env, ...env },
    cwd,
    input,
    timeout: 60_000,
  };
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

interface DaemonHandle {
  stop: () => void;
  waitForExit: () => Promise<void>;
}

async function startDaemon(
  monitorsDir: string,
  workspace: string,
  env: Record<string, string>,
  socketPath: string,
): Promise<DaemonHandle> {
  const child = spawn(
    'node',
    [
      CLI_PATH,
      'daemon',
      'run',
      monitorsDir,
      '--workspace',
      workspace,
      '--poll-ms',
      '200',
      '--socket',
      socketPath,
    ],
    {
      cwd: workspace,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf-8');
  child.stderr.setEncoding('utf-8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const handle: DaemonHandle = {
    stop: () => {
      child.kill('SIGTERM');
    },
    waitForExit: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        child.once('exit', () => resolve());
      }),
  };

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (
      existsSync(socketPath) &&
      stdout.includes('AgentMon daemon listening')
    ) {
      return handle;
    }
    if (child.exitCode !== null) {
      throw new Error(
        `Daemon exited early with code ${String(child.exitCode)}.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill('SIGTERM');
  throw new Error(
    `Timed out waiting for daemon startup.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
  );
}

let tempDir: string;

beforeAll(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), 'agentmon-transport-health-'));
});

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

// Issue #425: the delivery-transport health surface — "what is the listening
// method for this session, and is it healthy?".
//
// These drive the REAL CLI as a user does (`agentmonitors doctor`, subprocess,
// stdout + exit code) against a seeded transport registry in an isolated data
// root, because the property under test is cross-process by nature: one process
// writes a heartbeat, a different one reads it back and judges it. A unit test
// of the verdict alone (`transport-health.test.ts`) cannot prove the two halves
// agree on the registry layout, the socket resolution, or the wording a user
// actually sees.
//
// The misbinding cases run against a LIVE daemon with a registered lead
// session, because correlating "a channel bound to workspace X" with "the
// session waiting in workspace Y" is only possible through that session's host
// id — without it there is no link between the two, and the surface correctly
// has nothing to say.
//
// @see docs/specs/006-agent-integration.md §12 (transport health)
// @see docs/specs/005-cli-reference.md §15 (doctor)
describe('doctor delivery-transport health (issue #425)', () => {
  it('keeps unreadable files and reports newer formats without changing exit status', () => {
    const fixture = transportFixture('schema');
    const args = ['doctor', '--workspace', fixture.dir];
    const registry = path.join(fixture.dataHome, 'agentmonitors', 'transports');
    ensurePrivateDir(registry);
    /** Seed both sides of the cleanup age threshold for each unreadable format. */
    const seedUnreadable = (kind: string, content: string): string[] =>
      [0, UNREADABLE_HEARTBEAT_REAP_AGE_MS + 60_000].map((age) => {
        const file = path.join(registry, `${kind}-${age}.json`);
        writeFileSync(file, content);
        const mtime = new Date(Date.now() - age);
        utimesSync(file, mtime, mtime);
        return file;
      });
    const files = [
      ...seedUnreadable('older', '{"schemaVersion":0}'),
      ...seedUnreadable('bad-shape', '{}'),
      ...seedUnreadable('non-json', 'not json'),
    ];
    const baseline = runWithEnv(args, fixture.env, fixture.dir);
    expect(baseline.stdout).not.toContain('[registry-unverified]');
    expect(baseline.stdout).not.toContain('[heartbeat-newer-schema]');
    expect(baseline.stdout).toMatch(/^ {2}hook: not reporting$/m);
    expect(baseline.stdout).toMatch(/^ {2}channel: not reporting$/m);
    expect(baseline.exitCode).toBe(0);
    files.push(...seedUnreadable('newer', '{"schemaVersion":99}'));
    const result = runWithEnv(args, fixture.env, fixture.dir);
    expect(result.stdout).not.toContain('[registry-unverified]');
    expect
      .soft(result.stdout.match(/\[heartbeat-newer-schema\]/g))
      .toHaveLength(1);
    expect.soft(result.stdout.match(/newer record format/g)).toHaveLength(1);
    expect.soft(result.stdout.match(/Upgrade this CLI/g)).toHaveLength(1);
    expect(result.stdout).toContain('this CLI cannot read');
    expect
      .soft(result.stdout)
      .toMatch(/^ {2}hook: unknown \(newer heartbeat format\)$/m);
    expect
      .soft(result.stdout)
      .toMatch(/^ {2}channel: unknown \(newer heartbeat format\)$/m);
    expect(result.stdout).not.toMatch(
      /no .*transport has (ever )?reported in/i,
    );
    expect(result.exitCode).toBe(baseline.exitCode);
    for (const file of files) expect(existsSync(file)).toBe(true);
  });
  it('keeps newer-schema diagnostics advisory with an active lead session', async () => {
    const fixture = transportFixture('schema-lead');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      openLeadSession(fixture);
      const args = ['doctor', '--workspace', fixture.dir, '--format', 'json'];
      const registry = path.join(
        fixture.dataHome,
        'agentmonitors',
        'transports',
      );
      ensurePrivateDir(registry);
      writeFileSync(path.join(registry, 'older.json'), '{"schemaVersion":0}');
      writeFileSync(path.join(registry, 'malformed.json'), 'not json');
      const baseline = runWithEnv(args, fixture.env, fixture.dir);
      expect(baseline.stdout).not.toContain('registry-unverified');
      expect(baseline.stdout).not.toContain('heartbeat-newer-schema');
      expect(baseline.exitCode).toBe(0);
      const file = path.join(registry, 'channel-newer.json');
      writeFileSync(file, '{"schemaVersion":99}');

      const result = runWithEnv(args, fixture.env, fixture.dir);

      expect(result.stdout).not.toContain('registry-unverified');
      expect(result.exitCode).toBe(baseline.exitCode);
      expect(result.stdout.match(/heartbeat-newer-schema/g)).toHaveLength(1);
      expect(result.stdout).toContain('newer record format');
      expect(result.stdout).toContain('this CLI cannot read');
      expect(result.stdout).not.toMatch(
        /no .*transport has (ever )?reported in/i,
      );
      const payload = JSON.parse(result.stdout) as {
        checks: { name: string; status: string; detail: string }[];
      };
      for (const name of ['transport:hook', 'transport:channel']) {
        expect(payload.checks).toContainEqual(
          expect.objectContaining({
            name,
            status: 'idle',
            detail: expect.stringContaining('heartbeat evidence is unknown'),
          }),
        );
      }
      expect(payload.checks).toContainEqual(
        expect.objectContaining({
          name: 'delivery-verdict',
          status: 'idle',
          detail: expect.stringContaining('transport state is unknown'),
        }),
      );
      expect(existsSync(file)).toBe(true);
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  const SCHEDULE_MONITOR = `---
name: Heartbeat
watch:
  type: schedule
  cron: '* * * * *'
  timezone: UTC
urgency: normal
---
This monitor fires on a schedule.
`;

  const HOST_SESSION = 'transport-health-host';

  // The version a heartbeat carries is compared against the running CLI's own,
  // so a fixture must seed the REAL version unless it is deliberately
  // exercising version skew — otherwise every "healthy" case would also report
  // a skew and the negative control would prove nothing.
  const CLI_VERSION = runWithEnv(['--version'], {}).stdout.trim();

  interface TransportFixture {
    dir: string;
    monitorsRoot: string;
    dataHome: string;
    socketPath: string;
    env: Record<string, string>;
  }

  /**
   * An enabled workspace with one schedule monitor and an isolated
   * `XDG_DATA_HOME`, so the transport registry can neither see nor pollute the
   * developer's real one. `daemon once` runs a tick up front so the monitor is
   * observed — otherwise every case would also trip the pre-existing
   * `never observed` check and the exit code would stop telling us anything
   * about transports.
   */
  function transportFixture(label: string): TransportFixture {
    const dir = path.join(tempDir, `transports-${label}`);
    const monitorsRoot = path.join(dir, '.claude', 'monitors');
    const monitorDir = path.join(monitorsRoot, 'heartbeat');
    mkdirSync(monitorDir, { recursive: true });
    writeFileSync(
      path.join(monitorDir, 'MONITOR.md'),
      SCHEDULE_MONITOR,
      'utf-8',
    );

    const dataHome = path.join(dir, 'data-home');
    mkdirSync(dataHome, { recursive: true });
    const socketPath = path.join(
      tmpdir(),
      // Keep the label bounded when an operator supplies an owned temp parent.
      `tr-${label.slice(0, 8)}-${Date.now()}-${Math.random().toString(16).slice(2)}.sock`,
    );
    writeLocalState(dir, { enabled: true, socket: socketPath });

    const env = {
      XDG_DATA_HOME: dataHome,
      AGENTMONITORS_DB: path.join(dir, 'agentmon.db'),
      AGENTMONITORS_SOCKET: socketPath,
    };
    const once = runWithEnv(
      ['daemon', 'once', monitorsRoot, '--workspace', dir],
      env,
      dir,
    );
    expect(once.exitCode).toBe(0);

    return { dir, monitorsRoot, dataHome, socketPath, env };
  }

  /** Seed a record in a private registry, retaining overrides for diagnostic cases. */
  function seedHeartbeat(
    fixture: TransportFixture,
    transport: 'hook' | 'channel',
    overrides: Record<string, unknown> = {},
  ): void {
    const registry = path.join(fixture.dataHome, 'agentmonitors', 'transports');
    ensurePrivateDir(registry);
    const hostSessionId =
      (overrides['hostSessionId'] as string) ?? HOST_SESSION;
    const record = {
      schemaVersion: 1,
      transport,
      pid: 4242,
      cliPath: CLI_PATH,
      execPath: process.execPath,
      version: CLI_VERSION,
      home: process.env['HOME'] ?? tmpdir(),
      dataRoot: fixture.dataHome,
      workspacePath: fixture.dir,
      socketPath: fixture.socketPath,
      hostSessionId,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date().toISOString(),
      ttlMs: 30_000,
      ...(transport === 'channel'
        ? {
            channelRoute: {
              state: 'confirmed',
              evidence: 'confirmed-push',
              lastConfirmedAt: new Date().toISOString(),
            },
          }
        : {}),
      ...overrides,
    };
    // Both transports are keyed per host session in the real registry
    // (`heartbeatKey`, issue #425 review, round 6 follow-up) — using distinct
    // filenames per session here, rather than a shared literal name, is load
    // bearing: two hook heartbeats seeded for two different sessions must
    // land in two different files, or the second seed would silently
    // overwrite the first and no test could ever prove two active leads are
    // simultaneously covered.
    writeFileSync(
      path.join(registry, `${transport}-${hostSessionId}.json`),
      JSON.stringify(record, null, 2),
      'utf-8',
    );
  }

  /** Register a lead session so a session-scoped transport can be correlated. */
  /**
   * Register a lead session so a session-scoped transport can be correlated.
   * Returns the AgentMon session id (distinct from `HOST_SESSION`) so a caller
   * can drive its lifecycle further — e.g. `session close` for the
   * closed-session gating test below.
   */
  function openLeadSession(fixture: TransportFixture): string {
    const opened = runWithEnv(
      [
        'session',
        'open',
        '--host-session-id',
        HOST_SESSION,
        '--workspace',
        fixture.dir,
        '--format',
        'json',
      ],
      fixture.env,
      fixture.dir,
    );
    expect(opened.exitCode).toBe(0);
    return (JSON.parse(opened.stdout) as { id: string }).id;
  }

  // --- Failure mode (a): no daemon running for this workspace ---------------
  // The reviewer-agent incident — a hook-lazy-booted daemon reaped while an
  // idle listener fired no hooks to revive it, and nothing anywhere said so.
  // The lead session is registered FIRST, through a real (briefly live)
  // daemon, then that daemon is stopped before `doctor` runs — reproducing
  // the actual incident shape (a session that WAS active, now orphaned by a
  // reaped daemon) rather than "no daemon and no active lead", which is a
  // different, already-idle case gated by the ACTIVE-lead check (issue #425
  // review, round 3) and covered separately below.
  it('names the absent daemon as its own problem, distinct from the transports themselves', async () => {
    const fixture = transportFixture('no-daemon');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    openLeadSession(fixture);
    seedHeartbeat(fixture, 'hook');
    daemon.stop();
    await daemon.waitForExit();

    const result = runWithEnv(
      ['doctor', '--workspace', fixture.dir],
      fixture.env,
      fixture.dir,
    );

    expect(result.stdout).toContain('Delivery transports:');
    expect(result.stdout).toContain('[daemon-unreachable]');
    expect(result.stdout).toContain('No daemon is reachable at');
    // The transport itself is NOT blamed: "restart your session" would be the
    // wrong fix. The row still reads "listening, with nothing behind it".
    expect(result.stdout).toContain('hook: running');
    expect(result.stdout).toContain('agentmonitors daemon run');
    expect(result.stdout).toContain('NOT deliverable');
  });

  // --- Negative control: healthy, with a live daemon and a lead session ------
  it('reports a healthy verdict when the daemon is up and the transport is correctly bound', async () => {
    const fixture = transportFixture('healthy');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      openLeadSession(fixture);
      seedHeartbeat(fixture, 'hook');

      const result = runWithEnv(
        ['doctor', '--workspace', fixture.dir],
        fixture.env,
        fixture.dir,
      );

      expect(result.stdout).toContain('hook: running');
      expect(result.stdout).toContain(
        'delivery to active sessions in this workspace → via hook',
      );
      expect(result.stdout).toContain('✓ transport:hook');
      expect(result.stdout).not.toContain('[daemon-unreachable]');
      expect(result.stdout).not.toContain('[workspace-mismatch]');
      expect(result.stdout).not.toContain('NOT deliverable');
      expect(result.stdout.trimEnd().split('\n').at(-1)).toMatch(
        /^Verdict: ✓ Healthy: no checks failed\./,
      );

      // Disabling the workspace makes a previously observed hook unusable.
      writeLocalState(fixture.dir, {
        enabled: false,
        socket: fixture.socketPath,
      });
      const disabled = runWithEnv(
        ['doctor', '--workspace', fixture.dir, '--format', 'json'],
        fixture.env,
        fixture.dir,
      );
      expect(disabled.exitCode).toBe(1);
      expect(JSON.parse(disabled.stdout)).toMatchObject({
        deliverable: false,
        checks: expect.arrayContaining([
          expect.objectContaining({ name: 'project-enabled', status: 'fail' }),
          expect.objectContaining({ name: 'delivery-verdict', status: 'fail' }),
        ]),
        transports: expect.arrayContaining([
          expect.objectContaining({
            name: 'hook',
            healthy: false,
            problems: expect.arrayContaining([
              expect.objectContaining({ code: 'hook-workspace-disabled' }),
            ]),
          }),
        ]),
      });
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  it.each([true, false])(
    'reports an ended channel session without changing hook delivery (hook present: %s)',
    async (hookPresent) => {
      const fixture = transportFixture(`ended-${String(hookPresent)}`);
      const daemon = await startDaemon(
        fixture.monitorsRoot,
        fixture.dir,
        fixture.env,
        fixture.socketPath,
      );
      try {
        openLeadSession(fixture);
        if (hookPresent) {
          seedHeartbeat(fixture, 'hook');
        }
        seedHeartbeat(fixture, 'channel', { hostSessionId: 'ended-session' });
        const result = runWithEnv(
          ['doctor', '--workspace', fixture.dir, '--format', 'json'],
          fixture.env,
          fixture.dir,
        );
        const payload = JSON.parse(result.stdout) as {
          deliverable: boolean;
          transports: {
            name: string;
            healthy: boolean;
            problems: { code: string }[];
          }[];
          checks: { name: string; status: string }[];
        };
        expect(result.exitCode).toBe(hookPresent ? 0 : 1);
        expect(payload.deliverable).toBe(hookPresent);
        expect(payload.checks).toContainEqual(
          expect.objectContaining({
            name: 'delivery-verdict',
            status: hookPresent ? 'pass' : 'fail',
          }),
        );
        expect(payload.checks).toContainEqual(
          expect.objectContaining({
            name: 'transport:channel',
            status: hookPresent ? 'pass' : 'fail',
          }),
        );
        const channel = payload.transports.find(
          (transport) => transport.name === 'channel',
        );
        expect(channel?.healthy).toBe(hookPresent);
        expect(channel?.problems.map((problem) => problem.code)).toContain(
          'channel-session-unmatched',
        );
        const text = runWithEnv(
          ['doctor', '--workspace', fixture.dir],
          fixture.env,
          fixture.dir,
        );
        expect(text.stdout.split('Delivery transports:')[1]).toContain(
          '[channel-session-unmatched]',
        );
      } finally {
        daemon.stop();
        await daemon.waitForExit();
      }
    },
  );

  // --- Failure mode (b): bound to a different workspace ----------------------
  it('reports a channel bound to another workspace, naming both paths', async () => {
    const fixture = transportFixture('misbound');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      openLeadSession(fixture);
      // The reviewer-agent incident: the session was launched from $HOME, so
      // its channel resolved the home-directory workspace instead of the repo
      // whose monitors it was meant to receive. Same host session id, different
      // workspace — which is exactly what makes it correlatable at all.
      seedHeartbeat(fixture, 'channel', { workspacePath: '/somewhere/else' });

      const result = runWithEnv(
        ['doctor', '--workspace', fixture.dir],
        fixture.env,
        fixture.dir,
      );

      expect(result.stdout).toContain('[workspace-mismatch]');
      expect(result.stdout).toContain('/somewhere/else');
      expect(result.stdout).toContain(fixture.dir);
      expect(result.stdout).toContain('CLAUDE_PROJECT_DIR');
      // Reported as a transport-owned defect, never as the down-daemon problem:
      // the daemon here is perfectly healthy.
      expect(result.stdout).not.toContain('[daemon-unreachable]');
      expect(result.stdout).toContain('✗ transport:channel');
      expect(result.exitCode).toBe(1);
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  // --- Failure mode (d): channel present but not heartbeating ---------------
  it('reports a lapsed channel heartbeat as stale, not as absent', async () => {
    const fixture = transportFixture('stale-channel');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      openLeadSession(fixture);
      seedHeartbeat(fixture, 'channel', {
        updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      });

      const result = runWithEnv(
        ['doctor', '--workspace', fixture.dir],
        fixture.env,
        fixture.dir,
      );

      expect(result.stdout).toContain('[heartbeat-stale]');
      expect(result.stdout).toContain('channel: stale');
      // "Stale" and "never configured" need different fixes, so a lapsed
      // server must not be reported as simply missing.
      expect(result.stdout).not.toContain('channel: not reporting');
      expect(result.stdout).toContain('MCP server');
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  // --- Regression: a lapsed transport must stay reported across runs --------
  it('keeps reporting a lapsed transport on a SECOND doctor run (the diagnostic must not erase its own evidence)', async () => {
    // Reaping expired records from the READ path made `doctor` destroy the
    // proof of the failure it had just reported (issue #425 review): the first
    // run said `[heartbeat-stale]` and exited 1, and the second — same active
    // lead, same daemon, nothing recovered — found no record, took the "no
    // transport has ever reported in" branch and exited 0. A dead channel
    // server looked fixed purely because somebody had looked at it. It also
    // made `doctor` mutate state, which 005 §15 says it never does.
    const fixture = transportFixture('stale-persists');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      openLeadSession(fixture);
      seedHeartbeat(fixture, 'channel', {
        updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      });

      // Three consecutive invocations: the verdict must be identical every
      // time, because nothing about the world changed between them.
      for (const pass of [1, 2, 3]) {
        const result = runWithEnv(
          ['doctor', '--workspace', fixture.dir],
          fixture.env,
          fixture.dir,
        );
        expect(result.stdout, `run #${String(pass)}`).toContain(
          '[heartbeat-stale]',
        );
        expect(result.stdout, `run #${String(pass)}`).toContain(
          'channel: stale',
        );
        expect(result.stdout, `run #${String(pass)}`).not.toContain(
          'channel: not reporting',
        );
      }
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  // --- Negative control: no transport has reported in -----------------------
  it('reports "via none" without inventing a failure when nothing has registered', () => {
    const fixture = transportFixture('none');

    const result = runWithEnv(
      ['doctor', '--workspace', fixture.dir],
      fixture.env,
      fixture.dir,
    );

    expect(result.stdout).toContain('hook: not reporting');
    expect(result.stdout).toContain('channel: not reporting');
    expect(result.stdout).toContain('via none');
    // No lead session and no transport is the ordinary idle state, not a
    // degradation — it must not turn doctor red (matching the existing
    // `daemon-reachable`/`lead-session` idle discipline, issue #373).
    expect(result.exitCode).toBe(0);
  });

  // A claimed backlog is healthy under the fresh-batch policy: A stays unread,
  // B still surfaces, and only explicit acknowledgment removes either event.
  // Legacy-daemon mute remediation remains covered by transport-health.test.ts.
  it('keeps claimed work healthy and surfaces a fresh reminder before explicit scoped acknowledgment', async () => {
    // Each invocation (including a Vitest retry) owns a new DB and source state.
    const dir = mkdtempSync(path.join(tempDir, 'transports-progress-'));
    const monitorsRoot = path.join(dir, '.claude', 'monitors');
    const monitorDir = path.join(monitorsRoot, 'docs-watcher');
    mkdirSync(monitorDir, { recursive: true });
    const watchedFile = path.join(dir, 'watched.txt');
    writeFileSync(watchedFile, 'initial content', 'utf-8');
    writeFileSync(
      path.join(monitorDir, 'MONITOR.md'),
      [
        '---',
        'name: Docs watcher',
        'watch:',
        '  type: file-fingerprint',
        '  globs:',
        '    - "watched.txt"',
        `  cwd: ${JSON.stringify(dir)}`,
        '  interval: "1s"',
        'urgency: normal',
        '---',
        'When files change, review them.',
        '',
      ].join('\n'),
      'utf-8',
    );

    const dataHome = path.join(dir, 'data-home');
    mkdirSync(dataHome, { recursive: true });
    const socketPath = path.join(
      tmpdir(),
      `agentmon-tr-suppressed-${Date.now()}-${Math.random().toString(16).slice(2)}.sock`,
    );
    writeLocalState(dir, { enabled: true, socket: socketPath });
    const env = {
      XDG_DATA_HOME: dataHome,
      AGENTMONITORS_DB: path.join(dir, 'agentmon.db'),
      AGENTMONITORS_SOCKET: socketPath,
    };

    const fixture = { dir, monitorsRoot, dataHome, socketPath, env };
    // Complete the real source baseline before changing the file. Readiness of
    // a listening socket alone does not prove the first observation has run.
    const baseline = runWithEnv(
      ['daemon', 'once', monitorsRoot, '--workspace', dir],
      env,
      dir,
    );
    expect(baseline.exitCode, baseline.stderr).toBe(0);
    const daemon = await startDaemon(monitorsRoot, dir, env, socketPath);
    try {
      const sessionId = openLeadSession(fixture);
      const unreadIds = (): string[] => {
        const result = runWithEnv(
          [
            'events',
            'list',
            '--session',
            sessionId,
            '--unread',
            '--format',
            'json',
          ],
          env,
          dir,
        );
        expect(result.exitCode, result.stderr).toBe(0);
        return (JSON.parse(result.stdout) as { id: string }[]).map(
          (event) => event.id,
        );
      };
      const waitForUnread = async (count: number): Promise<string[]> => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const ids = unreadIds();
          if (ids.length >= count) {
            expect(ids).toHaveLength(count);
            return ids;
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        throw new Error(
          `Expected ${count} unread event(s), got ${unreadIds().length}`,
        );
      };
      const claim = () => {
        const result = runWithEnv(
          [
            'hook',
            'claim',
            '--session',
            sessionId,
            '--lifecycle',
            'turn-interruptible',
            '--format',
            'json',
          ],
          env,
          dir,
        );
        expect(result.exitCode, result.stderr).toBe(0);
        return JSON.parse(result.stdout) as {
          mode: string;
          urgency: string;
        } | null;
      };
      const diagnose = () =>
        callDaemon(
          'hook.diagnose',
          {
            sessionId,
            lifecycle: 'turn-interruptible',
          },
          { socketPath },
        );
      const assertHealthy = () => {
        // A registered transport makes this a positive delivery-health check,
        // rather than the idle "via none" outcome of an absent heartbeat.
        seedHeartbeat(fixture, 'hook');
        const result = runWithEnv(['doctor', '--workspace', dir], env, dir);
        expect(result.exitCode, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain('✓ delivery-verdict');
        expect(result.stdout).toContain('via hook');
        expect(result.stdout).not.toContain('[reminders-suppressed]');
        expect(result.stdout).not.toContain('coalesced-until-ack');
        expect(result.stdout).not.toContain('agentmonitors events ack');
      };
      const acknowledge = (eventId: string) => {
        const result = runWithEnv(
          [
            'events',
            'ack',
            '--session',
            sessionId,
            '--event-ids',
            eventId,
            '--socket',
            socketPath,
          ],
          env,
          dir,
        );
        expect(result.exitCode, result.stderr).toBe(0);
      };

      // This scenario publishes two complete versions. In-place truncation can
      // legitimately become a third source sample while another process reads.
      const replaceWatchedContent = (content: string): void => {
        const staged = `${watchedFile}.next`;
        writeFileSync(staged, content, 'utf-8');
        renameSync(staged, watchedFile);
      };
      expect(unreadIds()).toEqual([]);
      replaceWatchedContent('first changed content');
      const [a] = await waitForUnread(1);
      if (!a) throw new Error('First event missing');
      expect(claim()).toMatchObject({ mode: 'delivery', urgency: 'normal' });
      expect(unreadIds()).toEqual([a]);
      expect(claim()).toBeNull();
      expect((await diagnose()).holds).toEqual([
        expect.objectContaining({
          reason: 'no-new-work',
          pendingCount: 0,
          claimedEventIds: [a],
        }),
      ]);
      assertHealthy();

      // No acknowledgment of A occurs before B is observed and delivered.
      replaceWatchedContent('second changed content');
      const both = await waitForUnread(2);
      expect(both).toContain(a);
      const b = both.find((id) => id !== a);
      if (!b) throw new Error('Fresh event missing');
      expect((await diagnose()).holds).toEqual([]);
      expect(claim()).toMatchObject({ mode: 'delivery', urgency: 'normal' });
      expect(unreadIds().sort()).toEqual([a, b].sort());
      expect(claim()).toBeNull();
      expect((await diagnose()).holds[0]?.reason).toBe('no-new-work');
      assertHealthy();

      // Scoped acknowledgment clears only the selected durable event, even
      // though both have already been surfaced by separate reminders.
      acknowledge(a);
      expect(unreadIds()).toEqual([b]);
      expect(claim()).toBeNull();
      acknowledge(b);
      expect(unreadIds()).toEqual([]);
      expect((await diagnose()).holds).toEqual([]);
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  // --- `--json` structured contract -----------------------------------------
  it('exposes transports, the verdict, and remediation in --json', async () => {
    const fixture = transportFixture('json');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      openLeadSession(fixture);
      seedHeartbeat(fixture, 'channel', { workspacePath: '/somewhere/else' });
      seedHeartbeat(fixture, 'hook');

      const result = runWithEnv(
        ['doctor', '--workspace', fixture.dir, '--format', 'json'],
        fixture.env,
        fixture.dir,
      );

      const payload = JSON.parse(result.stdout) as {
        transports: {
          name: string;
          configured: boolean;
          running: boolean;
          healthy: boolean;
          boundTo: { workspacePath: string; socketPath: string } | null;
          version: string | null;
          lastDelivery: string | null;
          problems: { code: string; detail: string; remediation: string }[];
        }[];
        pipelineProblems: { code: string; remediation: string }[];
        deliveryWillReachThisSession: string;
        deliverable: boolean;
        verdict: string;
        remediation: string[];
      };

      expect(payload.transports.map((transport) => transport.name)).toEqual([
        'hook',
        'channel',
      ]);
      const channel = payload.transports.find(
        (transport) => transport.name === 'channel',
      );
      expect(channel?.configured).toBe(true);
      expect(channel?.healthy).toBe(false);
      expect(channel?.boundTo?.workspacePath).toBe('/somewhere/else');
      expect(channel?.version).toBe(CLI_VERSION);
      expect(channel?.problems.map((problem) => problem.code)).toContain(
        'workspace-mismatch',
      );
      // Every problem carries an actionable next step — never a bare
      // "unhealthy" with nothing the reader can do about it.
      for (const problem of channel?.problems ?? []) {
        expect(problem.remediation.length).toBeGreaterThan(0);
      }
      // The misbound channel is excluded from the listening method; the hook
      // transport is still the one that would reach this session.
      expect(payload.deliveryWillReachThisSession).toBe('hook');
      expect(payload.verdict).toContain(
        'delivery to active sessions in this workspace',
      );
      expect(payload.remediation.length).toBeGreaterThan(0);
      // `pipelineProblems` is present even when empty: an absent key would be
      // indistinguishable from "nothing was checked".
      expect(Array.isArray(payload.pipelineProblems)).toBe(true);
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  // --- Closed session: a fresh heartbeat is not an ACTIVE recipient (issue
  // #425 review, round 3, exit-code contract corrected round 5) -----------
  // `hook` is keyed per SESSION (`heartbeatKey`), so a now-closed session's
  // record stays within its 24h TTL — and looks "running" — long after that
  // session has closed. Without gating on an ACTIVE lead, `doctor` reported
  // `deliverable: true` / "via hook" for a recipient that no longer has a
  // live process to receive anything.
  //
  // A closed session is NOT a live degradation, though — it is the SAME
  // "nothing is open right now" state as the ordinary no-lead-session idle
  // case (005 §15: "no lead session at all" → `idle`/exit 0, even for a
  // transport that DID report in during some past session). Round 4's
  // review had this exiting 1/`fail`, reasoning a running heartbeat with no
  // recipient was a "real degradation" — but that contradicted the spec text
  // it shipped alongside, and every OTHER check gated on "is a session
  // currently open" (`lead-session`, `daemon-reachable`, the per-monitor
  // rollup) already treats a closed session identically to no session ever
  // having existed. `hasLeadSession` used to mean "any lead session EVER
  // registered", so it stayed `true` after close (the record is merely
  // marked `dormant`, not deleted) while `leadHostSessionIds` was correctly
  // filtered to ACTIVE — the two disagreeing is what let `daemon-reachable`
  // read the closed session as still-open while `transport:hook`/
  // `delivery-verdict` did not. Filtering to ACTIVE sessions consistently
  // across every gate (round 5) makes a closed session `idle`/exit 0 like any
  // other no-session-open state.
  it('reports no live session as idle — not a fail — once the only lead session has closed', async () => {
    const fixture = transportFixture('closed-session');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      const sessionId = openLeadSession(fixture);
      seedHeartbeat(fixture, 'hook');

      // Confirm the healthy baseline first: with the session still open, this
      // exact heartbeat DOES read as deliverable — otherwise the assertions
      // below would prove nothing about the close transition specifically.
      const before = runWithEnv(
        ['doctor', '--workspace', fixture.dir],
        fixture.env,
        fixture.dir,
      );
      expect(before.stdout).toContain(
        'delivery to active sessions in this workspace → via hook',
      );
      expect(before.exitCode).toBe(0);

      const closed = runWithEnv(
        ['session', 'close', sessionId, '--format', 'json'],
        fixture.env,
        fixture.dir,
      );
      expect(closed.exitCode).toBe(0);
      expect((JSON.parse(closed.stdout) as { status: string }).status).toBe(
        'dormant',
      );

      const result = runWithEnv(
        ['doctor', '--workspace', fixture.dir],
        fixture.env,
        fixture.dir,
      );

      // The heartbeat itself still reads as running — the transport process
      // never learned the session closed — but nothing is a valid recipient.
      expect(result.stdout).toContain('hook: running');
      expect(result.stdout).toContain('via none');
      expect(result.stdout).not.toContain(
        'delivery to active sessions in this workspace → via hook',
      );
      expect(result.stdout).toContain('no live session');
      // A closed session is the ordinary "nothing is open right now" idle
      // state, not a live degradation — 005 §15's exit-code contract, and the
      // same treatment `lead-session`/`daemon-reachable` already give it.
      expect(result.stdout).toContain('◇ delivery-verdict');
      expect(result.stdout).not.toContain('✗ delivery-verdict');
      expect(result.exitCode).toBe(0);

      const json = runWithEnv(
        ['doctor', '--workspace', fixture.dir, '--format', 'json'],
        fixture.env,
        fixture.dir,
      );
      const payload = JSON.parse(json.stdout) as {
        leadSession: boolean;
        deliveryWillReachThisSession: string;
        deliverable: boolean;
        ok: boolean;
      };
      expect(payload.leadSession).toBe(false);
      expect(payload.deliveryWillReachThisSession).toBe('none');
      expect(payload.deliverable).toBe(false);
      expect(payload.ok).toBe(true);
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  // --- One of several active leads has no channel listener (issue #425
  // review, round 5) --------------------------------------------------------
  // Proving "at least one active lead has a matching channel heartbeat" is
  // not the same as proving every one of them does. With two active leads and
  // a channel heartbeat for only one, the prior selection reported a clean
  // workspace-wide `deliverable: true` / channel-healthy verdict, silently
  // hiding that the SECOND active lead has no channel listener whatsoever.
  it('surfaces an active lead with no channel listener instead of a clean workspace-wide verdict', async () => {
    const fixture = transportFixture('uncovered-lead');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      const coveredHost = 'uncovered-lead-covered';
      const uncoveredHost = 'uncovered-lead-uncovered';
      const openedCovered = runWithEnv(
        [
          'session',
          'open',
          '--host-session-id',
          coveredHost,
          '--workspace',
          fixture.dir,
          '--format',
          'json',
        ],
        fixture.env,
        fixture.dir,
      );
      expect(openedCovered.exitCode).toBe(0);
      const openedUncovered = runWithEnv(
        [
          'session',
          'open',
          '--host-session-id',
          uncoveredHost,
          '--workspace',
          fixture.dir,
          '--format',
          'json',
        ],
        fixture.env,
        fixture.dir,
      );
      expect(openedUncovered.exitCode).toBe(0);

      // Only the first active lead gets a channel heartbeat; the second has
      // none at all.
      seedHeartbeat(fixture, 'channel', { hostSessionId: coveredHost });

      const result = runWithEnv(
        ['doctor', '--workspace', fixture.dir, '--format', 'json'],
        fixture.env,
        fixture.dir,
      );
      const payload = JSON.parse(result.stdout) as {
        transports: {
          name: string;
          healthy: boolean;
          problems: { code: string }[];
        }[];
        deliverable: boolean;
      };
      const channel = payload.transports.find((t) => t.name === 'channel');
      expect(channel?.problems.map((p) => p.code)).toContain(
        'channel-lead-uncovered',
      );
      expect(channel?.healthy).toBe(false);
      expect(payload.deliverable).toBe(false);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout).checks).toContainEqual(
        expect.objectContaining({ name: 'transport:channel', status: 'fail' }),
      );

      // Hook evidence for every active recipient makes the optional channel gap advisory.
      seedHeartbeat(fixture, 'hook', { hostSessionId: coveredHost });
      seedHeartbeat(fixture, 'hook', { hostSessionId: uncoveredHost });
      const covered = runWithEnv(
        ['doctor', '--workspace', fixture.dir, '--format', 'json'],
        fixture.env,
        fixture.dir,
      );
      const coveredPayload = JSON.parse(covered.stdout) as {
        deliverable: boolean;
        transports: { name: string; problems: { code: string }[] }[];
        checks: { name: string; status: string }[];
      };
      expect(covered.exitCode).toBe(0);
      expect(coveredPayload.deliverable).toBe(true);
      expect(coveredPayload.checks).toContainEqual(
        expect.objectContaining({ name: 'transport:channel', status: 'pass' }),
      );
      expect(
        coveredPayload.transports
          .find((transport) => transport.name === 'channel')
          ?.problems.map((problem) => problem.code),
      ).toContain('channel-lead-uncovered');
      const text = runWithEnv(
        ['doctor', '--workspace', fixture.dir],
        fixture.env,
        fixture.dir,
      );
      expect(text.stdout.split('Delivery transports:')[1]).toContain(
        '[channel-lead-uncovered]',
      );
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  it('surfaces an active lead with no hook invocation evidence, not just channel (issue #425 review, round 6)', async () => {
    // Regression: the every-active-lead-covered rule (round 5) was applied to
    // `channel` only. Hook heartbeats already carry `hostSessionId`, but with
    // two active leads and a hook heartbeat naming only one, a real daemon
    // previously read `deliveryWillReachThisSession: 'hook'` and
    // `deliverable: true` for the workspace, even though the second lead had
    // no hook invocation at all.
    const fixture = transportFixture('hook-uncovered-lead');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      const coveredHost = 'hook-uncovered-lead-covered';
      const uncoveredHost = 'hook-uncovered-lead-uncovered';
      const openedCovered = runWithEnv(
        [
          'session',
          'open',
          '--host-session-id',
          coveredHost,
          '--workspace',
          fixture.dir,
          '--format',
          'json',
        ],
        fixture.env,
        fixture.dir,
      );
      expect(openedCovered.exitCode).toBe(0);
      const openedUncovered = runWithEnv(
        [
          'session',
          'open',
          '--host-session-id',
          uncoveredHost,
          '--workspace',
          fixture.dir,
          '--format',
          'json',
        ],
        fixture.env,
        fixture.dir,
      );
      expect(openedUncovered.exitCode).toBe(0);

      // Only the covered lead's hook heartbeat is seeded, so the uncovered
      // lead has no per-session record of its own to match.
      seedHeartbeat(fixture, 'hook', { hostSessionId: coveredHost });

      const result = runWithEnv(
        ['doctor', '--workspace', fixture.dir, '--format', 'json'],
        fixture.env,
        fixture.dir,
      );
      const payload = JSON.parse(result.stdout) as {
        transports: {
          name: string;
          healthy: boolean;
          problems: { code: string }[];
        }[];
        deliverable: boolean;
      };
      const hook = payload.transports.find((t) => t.name === 'hook');
      expect(hook?.problems.map((p) => p.code)).toContain(
        'hook-lead-uncovered',
      );
      expect(hook?.healthy).toBe(false);
      expect(payload.deliverable).toBe(false);
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  // --- Positive control: TWO active leads, each covered by its OWN hook
  // record (issue #425 review round 10) --------------------------------------
  // The round-6-follow-up production fix (per-session hook keying) is only
  // proven by the negative case above, where a SECOND lead's record is
  // deliberately withheld — that alone can't tell "per-session keying works"
  // apart from "a wiring regression makes every hook record collide into one
  // file", because a collision would still leave exactly one record on disk,
  // which is indistinguishable from the uncovered lead's absent one. This
  // case seeds both leads' hook heartbeats and asserts BOTH records survive
  // and the workspace is fully deliverable — a coverage collapse back to a
  // single shared record would fail it.
  it('reports full hook coverage when every active lead has its own hook record', async () => {
    const fixture = transportFixture('hook-multi-lead-covered');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      const hostA = 'hook-multi-lead-covered-a';
      const hostB = 'hook-multi-lead-covered-b';
      const openedA = runWithEnv(
        [
          'session',
          'open',
          '--host-session-id',
          hostA,
          '--workspace',
          fixture.dir,
          '--format',
          'json',
        ],
        fixture.env,
        fixture.dir,
      );
      expect(openedA.exitCode).toBe(0);
      const openedB = runWithEnv(
        [
          'session',
          'open',
          '--host-session-id',
          hostB,
          '--workspace',
          fixture.dir,
          '--format',
          'json',
        ],
        fixture.env,
        fixture.dir,
      );
      expect(openedB.exitCode).toBe(0);

      // BOTH active leads get their own hook heartbeat by running the REAL
      // `hook deliver` with a `UserPromptSubmit` payload on stdin — exactly
      // what `UserPromptSubmit` invokes in a live session — rather than
      // `seedHeartbeat`'s hand-written JSON record (issue #425 review, round
      // 11). A hand-seeded record proves `computeTransportHealth`'s
      // aggregation logic in isolation, but it cannot catch a regression in
      // the WIRING this test exists to protect: if `hook deliver` stopped
      // forwarding `hostSessionId` from the payload, if `heartbeatKey`
      // regressed to per-workspace keying, or if `sanitizeKey`'s hash suffix
      // collided for two real session ids, every hand-seeded assertion above
      // would stay green while the production path silently broke. Driving
      // both sessions through the real command is what actually proves "two
      // active leads that each genuinely submitted a prompt are both
      // covered".
      const deliverA = runWithStdin(
        ['hook', 'deliver'],
        fixture.env,
        JSON.stringify({
          session_id: hostA,
          hook_event_name: 'UserPromptSubmit',
          cwd: fixture.dir,
        }),
        fixture.dir,
      );
      expect(deliverA.exitCode).toBe(0);
      const deliverB = runWithStdin(
        ['hook', 'deliver'],
        fixture.env,
        JSON.stringify({
          session_id: hostB,
          hook_event_name: 'UserPromptSubmit',
          cwd: fixture.dir,
        }),
        fixture.dir,
      );
      expect(deliverB.exitCode).toBe(0);

      const result = runWithEnv(
        ['doctor', '--workspace', fixture.dir, '--format', 'json'],
        fixture.env,
        fixture.dir,
      );
      const payload = JSON.parse(result.stdout) as {
        transports: {
          name: string;
          healthy: boolean;
          problems: { code: string }[];
        }[];
        deliverable: boolean;
      };
      const hook = payload.transports.find((t) => t.name === 'hook');
      expect(hook?.problems.map((p) => p.code)).not.toContain(
        'hook-lead-uncovered',
      );
      expect(hook?.healthy).toBe(true);
      expect(payload.deliverable).toBe(true);
      expect(result.exitCode).toBe(0);
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  // --- Channel route from host evidence (006 §4.5.2, issue #535) ------------
  // "Connected" is not evidence: a channel counts as a listening method only
  // once the host confirmed one of its pushes. These drive the real `doctor`
  // against the route a channel heartbeat reports.
  it('reports an unproven channel route as its own problem and delivers via hook (issue #535)', async () => {
    const fixture = transportFixture('route-unproven');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      openLeadSession(fixture);
      seedHeartbeat(fixture, 'hook');
      seedHeartbeat(fixture, 'channel', {
        channelRoute: { state: 'unproven', evidence: 'unconfirmed-push' },
      });

      const text = runWithEnv(
        ['doctor', '--workspace', fixture.dir],
        fixture.env,
        fixture.dir,
      );
      expect(text.stdout).toContain('route=unproven(unconfirmed-push)');
      expect(text.stdout).toContain('[channel-route-unproven]');
      expect(text.stdout).toContain('the host did not confirm a push');
      expect(text.stdout).toContain(
        '--dangerously-load-development-channels plugin:agentmonitors@agentmonitors',
      );
      expect(text.stdout).toContain(
        'delivery to active sessions in this workspace → via hook',
      );
      expect(text.stdout).not.toContain('channel-registration-unverified');
      // The hook path listens, so an unproven channel alone does not fail
      // doctor: the channel row passes with a note, and nothing else fails.
      expect(text.stdout).not.toContain('NOT deliverable');
      expect(text.stdout).toContain('✓ transport:channel');
      expect(text.stdout).toContain(
        'route unproven, so not counted as listening',
      );
      expect(text.stdout).not.toContain('✗ transport:channel');
      expect(text.exitCode).toBe(0);

      const json = runWithEnv(
        ['doctor', '--workspace', fixture.dir, '--format', 'json'],
        fixture.env,
        fixture.dir,
      );
      const payload = JSON.parse(json.stdout) as {
        transports: {
          name: string;
          healthy: boolean;
          route?: { state: string; evidence: string };
        }[];
        deliveryWillReachThisSession: string;
      };
      const channel = payload.transports.find((t) => t.name === 'channel');
      expect(channel?.route).toEqual({
        state: 'unproven',
        evidence: 'unconfirmed-push',
      });
      expect(channel?.healthy).toBe(false);
      expect(payload.deliveryWillReachThisSession).toBe('hook');
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  it('fails the delivery verdict when an unproven channel is the only transport (issue #535)', async () => {
    const fixture = transportFixture('route-unproven-alone');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      openLeadSession(fixture);
      seedHeartbeat(fixture, 'channel', {
        channelRoute: { state: 'unproven', evidence: 'unconfirmed-push' },
      });

      const result = runWithEnv(
        ['doctor', '--workspace', fixture.dir],
        fixture.env,
        fixture.dir,
      );
      // Nothing proven listens, so nothing reaches the session: the verdict
      // says so, even though the channel row itself is not the failure.
      expect(result.stdout).toContain(
        'delivery to active sessions in this workspace → via none',
      );
      expect(result.stdout).toContain('✗ delivery-verdict');
      expect(result.exitCode).toBe(1);
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  it('reports a host-confirmed channel route and counts the channel as listening (issue #535)', async () => {
    const fixture = transportFixture('route-confirmed');
    const daemon = await startDaemon(
      fixture.monitorsRoot,
      fixture.dir,
      fixture.env,
      fixture.socketPath,
    );
    try {
      openLeadSession(fixture);
      seedHeartbeat(fixture, 'hook');
      const confirmedAt = '2026-11-23T17:05:48.034Z';
      seedHeartbeat(fixture, 'channel', {
        channelRoute: {
          state: 'confirmed',
          evidence: 'confirmed-push',
          lastConfirmedAt: confirmedAt,
        },
      });

      const text = runWithEnv(
        ['doctor', '--workspace', fixture.dir],
        fixture.env,
        fixture.dir,
      );
      expect(text.stdout).toContain(`route=confirmed(${confirmedAt})`);
      expect(text.stdout).not.toContain('[channel-route-unproven]');
      expect(text.stdout).toContain(
        'delivery to active sessions in this workspace → via both',
      );
    } finally {
      daemon.stop();
      await daemon.waitForExit();
    }
  }, 30_000);

  it('`hook deliver` records the session transcript path (path only) as the channel confirmation source (issue #535)', () => {
    const fixture = transportFixture('evidence-record');
    const hostSessionId = 'evidence-record-session';
    const transcriptPath = path.join(fixture.dir, `${hostSessionId}.jsonl`);
    writeFileSync(transcriptPath, '{"type":"user","secret":"do-not-copy"}\n');

    const deliver = runWithStdin(
      ['hook', 'deliver'],
      fixture.env,
      JSON.stringify({
        session_id: hostSessionId,
        hook_event_name: 'UserPromptSubmit',
        cwd: fixture.dir,
        transcript_path: transcriptPath,
      }),
      fixture.dir,
    );
    expect(deliver.exitCode).toBe(0);

    const dir = path.join(fixture.dataHome, 'agentmonitors', 'host-evidence');
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const stored = readFileSync(path.join(dir, files[0] ?? ''), 'utf-8');
    expect(JSON.parse(stored)).toMatchObject({
      hostSessionId,
      transcriptPath,
    });
    // Nothing from the transcript itself is copied.
    expect(stored).not.toContain('do-not-copy');
  });
});
