import { tmpdir } from 'node:os';
import {
  ensurePrivateDir,
  type AgentMonitorRuntime,
  type AgentSessionRecord,
} from '@agentmonitors/core';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  diagnoseHookDeliveryClient,
  doctorReportClient,
  doctorReportInProcess,
  UnconfirmedWorkspaceScopeError,
} from '../runtime-client.js';
import { doctorCommand, gatherDeliveryDiagnoses } from './doctor.js';
import { hostModeForRoute } from '../codex-host-mode.js';
import {
  DaemonConnectionError,
  DaemonUnsupportedRequestError,
} from '../daemon-ipc.js';
import { doctorReply } from '../daemon-replies.js';
import { daemonMethods } from '../daemon-methods.js';
import * as heartbeatRegistry from '../transport-heartbeat.js';
import os from 'node:os';
import { resolveDataRoot } from '../workspace-paths.js';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { writeLocalState } from '../local-state.js';
import * as environmentModule from '../doctor-environment.js';
import { getCliVersion } from '../cli-version.js';

vi.mock('../doctor-environment.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../doctor-environment.js')>();
  return {
    ...original,
    environmentSystem: {
      ...original.environmentSystem,
      lookup: () => undefined,
      readFile: () => '#!/usr/bin/env node\n',
    },
  };
});

it.each([
  [
    'binary-wrapper',
    {
      lookup: () => '/opt/bin/agentmonitors',
      readFile: () => '#!/bin/sh\nexec node "/other/cli" "$@"\n',
    },
  ],
  [
    'data-root-temporary',
    { dataRoot: { path: '/tmp/data', source: 'env' as const } },
  ],
  [
    'local-path-mismatch',
    { localState: { enabled: true, db: '/elsewhere/db' } },
  ],
  ['daemon-version-mismatch', { daemonVersion: '0.9.0' }],
  ['clean', {}],
])(
  'renders %s environment evidence in both formats without affecting exit status',
  async (code, change) => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'doctor-env-'));
    const report = {
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: [],
      hasLeadSession: false,
    };
    writeLocalState(workspace, { enabled: true });
    vi.mocked(doctorReportClient).mockResolvedValue(report);
    const input = {
      argv: ['/usr/bin/node', '/opt/cli'],
      env: { PATH: '/opt' },
      dataRoot: { path: '/home/user/data', source: 'default' as const },
      localState: { enabled: true, db: '/home/user/data/db' },
      cliVersion: '1.0.0',
      daemonVersion: '1.0.0',
      channelVersion: undefined,
      tempRoots: ['/tmp'],
      readFile: () => '#!/usr/bin/env node\n',
      realpath: (p: string) => p,
      lookup: () => '/opt/cli',
      ...change,
    };
    const environment = environmentModule.collectEnvironment(input);
    const collect = vi
      .spyOn(environmentModule, 'collectEnvironment')
      .mockReturnValue(environment);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const previous = process.exitCode;
    try {
      process.exitCode = 0;
      await doctorCommand.parseAsync(
        ['--workspace', workspace, '--socket', SOCKET, '--format', 'text'],
        { from: 'user' },
      );
      const text = String(log.mock.lastCall?.[0]);
      const textExit = process.exitCode;
      process.exitCode = 0;
      await doctorCommand.parseAsync(
        ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
        { from: 'user' },
      );
      const json = JSON.parse(String(log.mock.lastCall?.[0]));
      expect(process.exitCode).toBe(textExit);
      expect(text).toContain('Environment:');
      expect(json.environment.findings).toEqual(environment.findings);
      if (code === 'clean') {
        expect(environment.findings).toEqual([]);
      } else {
        const finding = environment.findings.find((item) => item.code === code);
        expect(finding?.remediation).toBeTruthy();
        expect(text).toContain(code);
        expect(text).toContain(finding?.remediation);
      }
      expect(textExit).toBe(0);
    } finally {
      process.exitCode = previous;
      collect.mockRestore();
      log.mockRestore();
      rmSync(workspace, { recursive: true, force: true });
    }
  },
);

it.each([
  {
    name: 'database',
    code: 'daemon-db-mismatch',
    field: 'db',
    reply: 'daemonDbPath',
  },
  {
    name: 'binary',
    code: 'daemon-binary-mismatch',
    field: 'binary',
    reply: 'daemonBinary',
  },
  {
    name: 'retargeted-binary',
    code: 'daemon-binary-mismatch',
    field: 'binary',
    reply: 'daemonBinary',
  },
  {
    name: 'root',
    code: 'daemon-root-mismatch',
    field: 'dataRoot',
    reply: 'daemonDataRoot',
  },
  { name: 'legacy', code: null, field: 'db', reply: null },
] as const)(
  'checks serving daemon $name provenance in text and JSON',
  async ({ name, code, field, reply }) => {
    const workspace = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'doctor-db-')),
    );
    const selected = path.join(workspace, 'new.db');
    const serving = path.join(workspace, `old-${name}`);
    if (name === 'retargeted-binary') {
      writeFileSync(serving, '');
      expect(realpathSync(serving)).toBe(serving);
      rmSync(serving);
      symlinkSync(realpathSync(process.argv[1] ?? ''), serving, 'file');
      expect(realpathSync(serving)).not.toBe(serving);
    }
    vi.stubEnv('XDG_DATA_HOME', workspace);
    vi.stubEnv('AGENTMONITORS_DB', undefined);
    writeLocalState(workspace, { enabled: true, db: selected, socket: SOCKET });
    vi.mocked(doctorReportClient).mockResolvedValue({
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: [],
      hasLeadSession: false,
      ...(reply ? { [reply]: serving } : {}),
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    onTestFinished(() => {
      process.exitCode = prior;
      log.mockRestore();
      vi.unstubAllEnvs();
      rmSync(workspace, { recursive: true, force: true });
    });
    const exitCode = reply ? 1 : 0;
    process.exitCode = 0;
    await doctorCommand.parseAsync(['--workspace', workspace], {
      from: 'user',
    });
    expect(process.exitCode).toBe(exitCode);
    const text = String(log.mock.lastCall?.[0]);
    expect(text).toContain(`db: ${selected}`);
    expect(text).toContain(reply ? serving : 'database unknown');
    process.exitCode = 0;
    await doctorCommand.parseAsync(['--workspace', workspace, '--json'], {
      from: 'user',
    });
    expect(process.exitCode).toBe(exitCode);
    const { environment, checks, ok } = JSON.parse(
      String(log.mock.lastCall?.[0]),
    );
    expect(ok).toBe(exitCode === 0);
    expect(environment.selectedPaths.db).toBe(selected);
    expect(environment.daemon[field]).toBe(reply ? serving : null);
    const mismatch = environment.findings.find(
      (finding: { code: string }) => finding.code === code,
    );
    if (code) {
      expect(mismatch?.remediation).toMatch(/restart/i);
      expect(text).toContain(`Error [${code}]`);
      expect(text).toContain(`✗ ${code}:`);
      expect(text).toContain(mismatch.remediation);
      expect(checks).toContainEqual(
        expect.objectContaining({
          name: code,
          status: 'fail',
          remediation: mismatch.remediation,
        }),
      );
    } else {
      expect(
        environment.findings.map(({ code }: { code: string }) => code),
      ).not.toContain('daemon-db-mismatch');
    }
  },
);

it('accepts the same data root when the daemon used a relative path from another directory', async () => {
  const workspace = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'doctor-relative-root-')),
  );
  const daemonCwd = path.join(workspace, 'daemon');
  const dataRoot = path.join(daemonCwd, 'state');
  mkdirSync(dataRoot, { recursive: true });
  writeLocalState(workspace, { enabled: true, socket: SOCKET });
  const previousExit = process.exitCode;
  const cwd = process.cwd();
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  onTestFinished(() => {
    process.exitCode = previousExit;
    log.mockRestore();
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });
  const runtime = {
    doctorReport: async () => ({
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: [],
      hasLeadSession: false,
    }),
  } as unknown as AgentMonitorRuntime;
  try {
    process.chdir(daemonCwd);
    vi.stubEnv('XDG_DATA_HOME', 'state');
    vi.mocked(doctorReportClient).mockResolvedValue(
      await daemonMethods['doctor.report'].dispatch(
        { monitorsDir: workspace, workspacePath: workspace },
        {
          runtime,
          dbPath: ':memory:',
          stop: vi.fn(),
          reapAfterMs: 0,
          codexDeliveryStatus: undefined,
        },
      ),
    );
  } finally {
    process.chdir(cwd);
  }

  vi.stubEnv('XDG_DATA_HOME', dataRoot);
  vi.stubEnv('AGENTMONITORS_DB', ':memory:');
  process.exitCode = 0;
  await doctorCommand.parseAsync(['--workspace', workspace], { from: 'user' });
  expect(process.exitCode).toBe(0);
  expect(String(log.mock.lastCall?.[0])).not.toContain('daemon-root-mismatch');
  await doctorCommand.parseAsync(['--workspace', workspace, '--json'], {
    from: 'user',
  });
  expect(process.exitCode).toBe(0);
  const report = JSON.parse(String(log.mock.lastCall?.[0]));
  expect(report.ok).toBe(true);
  expect(report.environment.daemon.dataRoot).toBe(dataRoot);
  expect(report.environment.findings).not.toContainEqual(
    expect.objectContaining({ code: 'daemon-root-mismatch' }),
  );
});

it.each([
  { mismatched: ['hook', 'channel'], reach: 'none', activeLead: true },
  { mismatched: ['channel'], reach: 'hook', activeLead: true },
  { mismatched: ['hook'], reach: 'channel', activeLead: true },
  { mismatched: [], reach: 'both', activeLead: true },
  { mismatched: ['hook'], reach: 'none', activeLead: false },
  { mismatched: ['channel'], reach: 'none', activeLead: false },
  { mismatched: [], reach: 'none', activeLead: false },
  {
    mismatched: ['hook'],
    reach: 'channel',
    activeLead: true,
    rootMismatch: true,
  },
  {
    mismatched: ['channel'],
    reach: 'none',
    activeLead: false,
    rootMismatch: true,
  },
])(
  'checks transport provenance for $mismatched with reach $reach and active lead $activeLead (data root: $rootMismatch)',
  async ({ mismatched, reach, activeLead, rootMismatch }) => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'doctor-transport-cli-'));
    const otherRoot = path.join(workspace, 'other-data-root');
    const problemCode = rootMismatch
      ? 'environment-mismatch'
      : 'cli-path-mismatch';
    vi.stubEnv('XDG_DATA_HOME', workspace);
    const session = {
      ...leadSession('transport-cli'),
      workspacePath: workspace,
    };
    writeLocalState(workspace, { enabled: true, socket: SOCKET });
    const paths = {
      hook: path.join(workspace, 'hook.cjs'),
      channel: path.join(workspace, 'channel.cjs'),
    };
    for (const [transport, cliPath] of Object.entries(paths)) {
      if (!rootMismatch && mismatched.includes(transport)) {
        writeFileSync(cliPath, '');
      } else {
        expect(process.argv[1]).toBeTruthy();
        symlinkSync(path.resolve(process.argv[1] ?? ''), cliPath, 'file');
      }
    }
    const records = (['hook', 'channel'] as const).map((transport) => ({
      schemaVersion: heartbeatRegistry.TRANSPORT_HEARTBEAT_SCHEMA_VERSION,
      transport,
      cliPath: paths[transport],
      execPath: process.execPath,
      pid: process.pid,
      version: getCliVersion(),
      home: os.homedir(),
      dataRoot:
        rootMismatch && mismatched.includes(transport) ? otherRoot : workspace,
      workspacePath: workspace,
      socketPath: SOCKET,
      hostSessionId: session.hostSessionId,
      sessionId: session.id,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ttlMs: 60_000,
      ...(transport === 'channel'
        ? {
            channelRoute: {
              state: 'confirmed' as const,
              evidence: 'confirmed-push' as const,
              lastConfirmedAt: new Date().toISOString(),
            },
          }
        : {}),
    }));
    const registry = vi
      .spyOn(heartbeatRegistry, 'readTransportHeartbeatsResult')
      .mockReturnValue({
        records,
        newerSchemaPresent: false,
        readFailed: false,
      });
    vi.mocked(doctorReportClient).mockResolvedValue({
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      // A monitored workspace: a channel here has something to deliver.
      monitors: [
        {
          id: 'watched',
          displayName: 'Watched',
          sourceName: 'schedule',
          urgency: 'normal',
          valid: true,
          lastObservedAt: new Date(),
          neverObserved: false,
          due: false,
          cadence: 'every 30s',
          delivery: {
            unread: 0,
            claimed: 0,
            acknowledged: 0,
            netSuppressed: 0,
          },
        },
      ],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: activeLead ? [session] : [],
      hasLeadSession: activeLead,
    });
    mockedDiagnose.mockResolvedValue({
      sessionId: session.id,
      lifecycle: 'turn-idle',
      unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
      holds: [],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    onTestFinished(() => {
      process.exitCode = prior;
      log.mockRestore();
      registry.mockRestore();
      vi.unstubAllEnvs();
      rmSync(workspace, { recursive: true, force: true });
    });
    process.exitCode = 0;
    await doctorCommand.parseAsync(['--workspace', workspace], {
      from: 'user',
    });
    const text = String(log.mock.lastCall?.[0]);
    const expectedExit = mismatched.length > 0 ? 1 : 0;
    expect(process.exitCode).toBe(expectedExit);
    process.exitCode = 0;
    await doctorCommand.parseAsync(['--workspace', workspace, '--json'], {
      from: 'user',
    });
    const report = JSON.parse(String(log.mock.lastCall?.[0]));
    expect(process.exitCode).toBe(expectedExit);
    expect(report).toMatchObject({
      ok: expectedExit === 0,
      leadSession: activeLead,
      deliverable: reach !== 'none',
      deliveryWillReachThisSession: reach,
    });
    if (!activeLead) {
      const idleDetail = expect.stringContaining(
        'no lead session is currently open',
      );
      expect(text).toContain('◇ delivery-verdict:');
      expect(report.checks).toContainEqual(
        expect.objectContaining({
          name: 'delivery-verdict',
          status: 'idle',
          detail: idleDetail,
        }),
      );
      expect(report.verdict).toEqual(idleDetail);
    }
    if (mismatched.length > 0) {
      expect(text).not.toContain('(healthy)');
      if (reach !== 'none') {
        expect(text).toContain(
          rootMismatch
            ? '(deliverable with a data root mismatch)'
            : '(deliverable with an installation mismatch)',
        );
      }
    } else if (activeLead) {
      expect(text).toContain('(healthy)');
    }
    expect(report.transports).toHaveLength(2);
    for (const record of records) {
      const status = report.transports.find(
        (transport: { name: string }) => transport.name === record.transport,
      );
      const problem = status.problems.find(
        (entry: { code: string }) => entry.code === problemCode,
      );
      const differs = mismatched.includes(record.transport);
      expect(report.checks).toContainEqual(
        expect.objectContaining({
          name: `transport:${record.transport}`,
          status: differs ? 'fail' : activeLead ? 'pass' : 'idle',
        }),
      );
      if (differs) {
        expect(text).toContain(`✗ transport:${record.transport}:`);
        expect(status.healthy).toBe(false);
        expect(problem?.detail).toContain(
          rootMismatch ? otherRoot : record.cliPath,
        );
        expect(problem?.remediation).toContain(
          rootMismatch ? 'XDG_DATA_HOME' : 'intended installation',
        );
        expect(text).toContain(`[${problemCode}] ${problem.detail}`);
        expect(text).toContain(problem.remediation);
      } else {
        expect(problem).toBeUndefined();
        expect(status.healthy).toBe(true);
      }
    }
  },
);

it.each([
  ['text', 'legacy'],
  ['json', 'legacy'],
  ['text', 'classified'],
  ['json', 'classified'],
] as const)(
  'reports %s delivery counts from a %s daemon',
  async (format, reply) => {
    const workspace = tmpdir();
    const session = {
      ...leadSession('legacy-doctor'),
      workspacePath: workspace,
    };
    const delivery =
      reply === 'legacy'
        ? { unread: 0, claimed: 2, acknowledged: 0 }
        : { unread: 0, claimed: 1, acknowledged: 0, netSuppressed: 1 };
    const report = doctorReply.parse(
      JSON.parse(
        JSON.stringify({
          generatedAt: new Date(),
          monitorsDir: workspace,
          workspacePath: workspace,
          monitorsDirExists: true,
          monitors: [
            {
              id: 'net-mon',
              displayName: 'Net monitor',
              sourceName: 'schedule',
              urgency: 'high',
              valid: true,
              neverObserved: true,
              due: false,
              cadence: '1m',
              delivery,
            },
          ],
          invalidCount: 0,
          duplicateIds: [],
          parseErrors: [],
          leadSessions: [session],
          hasLeadSession: true,
        }),
      ),
    );
    vi.mocked(doctorReportClient).mockResolvedValue({
      ...report,
      workspacePath: workspace,
    });
    mockedDiagnose.mockResolvedValue({
      sessionId: session.id,
      lifecycle: 'turn-idle',
      unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
      holds: [],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    try {
      await doctorCommand.parseAsync(
        ['--workspace', workspace, '--socket', SOCKET, '--format', format],
        { from: 'user' },
      );
      const output = log.mock.calls.map(([line]) => String(line)).join('\n');
      if (format === 'text') {
        if (reply === 'legacy') {
          expect(output).toContain(
            'delivery-counts=unavailable (older daemon)',
          );
          expect(output).not.toContain('unread/claimed/acked/net-suppressed=');
        } else {
          expect(output).toContain(
            'unread/claimed/acked/net-suppressed=0/1/0/1',
          );
        }
      } else {
        expect(JSON.parse(output).monitors[0].delivery).toEqual(
          reply === 'legacy'
            ? {
                unread: null,
                claimed: null,
                acknowledged: null,
                netSuppressed: null,
              }
            : delivery,
        );
      }
    } finally {
      log.mockRestore();
      process.exitCode = prior;
    }
  },
);

it.each(['report', 'delivery diagnosis', 'final report'] as const)(
  'exits with a restart error if the live %s cannot confirm scope',
  async (source) => {
    const session = leadSession('claude');
    const report = {
      generatedAt: new Date(),
      monitorsDir: '/a/monitors',
      workspacePath: '/a',
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: [session],
      hasLeadSession: true,
    };
    const error = new UnconfirmedWorkspaceScopeError();
    const reportClient = vi.mocked(doctorReportClient);
    reportClient.mockReset().mockResolvedValue(report);
    mockedDiagnose.mockReset().mockResolvedValue({
      sessionId: session.id,
      lifecycle: 'turn-idle',
      unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
      holds: [],
    });
    if (source === 'report') reportClient.mockRejectedValueOnce(error);
    if (source === 'delivery diagnosis')
      mockedDiagnose.mockRejectedValueOnce(error);
    if (source === 'final report') {
      reportClient.mockResolvedValueOnce(report).mockRejectedValueOnce(error);
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const offline = vi.mocked(doctorReportInProcess);
    offline.mockClear();
    const prior = process.exitCode;
    process.exitCode = 0;
    try {
      await doctorCommand.parseAsync(
        ['--workspace', '/a', '--socket', SOCKET, '--format', 'json'],
        { from: 'user' },
      );
      expect.soft(process.exitCode).toBe(1);
      expect.soft(offline).not.toHaveBeenCalled();
      expect(JSON.parse(String(log.mock.lastCall?.[0]))).toEqual({
        error: expect.stringMatching(
          /too old for workspace-scoped diagnostics.*restart/i,
        ),
        environment: expect.objectContaining({ findings: expect.any(Array) }),
      });
    } finally {
      log.mockRestore();
      process.exitCode = prior;
    }
  },
);

it.each(['codex-hook', 'claude-hook', 'codex-push'] as const)(
  'classifies %s after disabling a workspace with a fresh hook heartbeat',
  async (scenario) => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'doctor-disabled-'));
    const dataRoot = mkdtempSync(path.join(tmpdir(), 'doctor-disabled-data-'));
    const previous = process.env['XDG_DATA_HOME'];
    process.env['XDG_DATA_HOME'] = dataRoot;
    const codex = scenario !== 'claude-hook';
    const session = {
      ...leadSession('disabled'),
      adapter: codex ? 'codex' : 'claude-code',
    };
    writeLocalState(workspace, { enabled: true, socket: SOCKET });
    const heartbeat = heartbeatRegistry.writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: workspace,
      socketPath: SOCKET,
      hostSessionId: session.hostSessionId,
      sessionId: session.id,
      ...(codex ? { adapter: 'codex' } : {}),
    });
    expect(heartbeat).toBeDefined();
    expect(heartbeatRegistry.readTransportHeartbeats()).toHaveLength(1);
    const report = {
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: [session],
      hasLeadSession: true,
      ...(codex
        ? {
            codexDelivery: [
              {
                hostSessionId: session.hostSessionId,
                attachment: 'unknown' as const,
                delivery:
                  scenario === 'codex-push'
                    ? ('push available' as const)
                    : ('push unavailable' as const),
                ...(scenario === 'codex-push'
                  ? {
                      turnState: 'active' as const,
                      verifiedAt: new Date().toISOString(),
                    }
                  : {}),
              },
            ],
          }
        : {}),
    };
    vi.mocked(doctorReportClient).mockResolvedValue(report);
    mockedDiagnose.mockImplementation(async (id, lifecycle) => ({
      sessionId: id,
      lifecycle,
      unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
      holds: [],
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    try {
      if (scenario === 'codex-hook') {
        const runDoctor = async (socket = SOCKET) => {
          await doctorCommand.parseAsync(
            [
              '--workspace',
              workspace,
              '--dir',
              workspace,
              '--socket',
              socket,
              '--format',
              'json',
            ],
            { from: 'user' },
          );
          return JSON.parse(String(log.mock.lastCall?.[0]));
        };
        expect(await runDoctor()).toMatchObject({
          deliverable: true,
          codexDelivery: [{ route: 'hook fallback' }],
        });
        expect(
          await runDoctor(`${path.dirname(SOCKET)}/./${path.basename(SOCKET)}`),
        ).toMatchObject({
          deliverable: true,
          codexDelivery: [{ route: 'hook fallback' }],
        });
        writeLocalState(workspace, { enabled: true });
        expect(await runDoctor()).toMatchObject({
          deliverable: false,
          codexDelivery: [
            {
              route: 'nothing delivering',
              reason: expect.stringMatching(
                /standard hook.*missing.*cannot verify.*--socket/i,
              ),
              remediation: expect.stringContaining('socket'),
            },
          ],
        });
        writeLocalState(workspace, {
          enabled: true,
          socket: '/other/daemon.sock',
        });
        expect(await runDoctor()).toMatchObject({
          deliverable: false,
          codexDelivery: [
            {
              route: 'nothing delivering',
              reason: expect.stringContaining('different'),
            },
          ],
        });
        writeLocalState(workspace, { enabled: true, socket: SOCKET });
        expect(await runDoctor()).toMatchObject({
          deliverable: true,
          codexDelivery: [{ route: 'hook fallback' }],
        });
      }
      writeLocalState(workspace, { enabled: false, socket: SOCKET });
      await doctorCommand.parseAsync(
        [
          '--workspace',
          workspace,
          '--dir',
          workspace,
          '--socket',
          SOCKET,
          '--format',
          'json',
        ],
        { from: 'user' },
      );
      const result = JSON.parse(String(log.mock.lastCall?.[0]));
      const verdict = result.checks.find(
        (entry: { name: string }) => entry.name === 'delivery-verdict',
      );
      expect(result.deliverable).toBe(scenario === 'codex-push');
      expect(verdict.status).toBe(scenario === 'codex-push' ? 'pass' : 'fail');
      expect(result.deliveryWillReachThisSession).toBe(
        scenario === 'codex-push' ? 'codex' : 'none',
      );
      if (codex)
        expect(result.codexDelivery[0].route).toBe(
          scenario === 'codex-push' ? 'app-server push' : 'nothing delivering',
        );
    } finally {
      process.exitCode = prior;
      log.mockRestore();
      if (previous === undefined) delete process.env['XDG_DATA_HOME'];
      else process.env['XDG_DATA_HOME'] = previous;
      rmSync(workspace, { recursive: true, force: true });
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

it('retains a failed diagnosis for a lead still active after the final report', async () => {
  const workspace = tmpdir();
  const session = { ...leadSession('still-active'), adapter: 'codex' };
  const report = {
    generatedAt: new Date(),
    monitorsDir: workspace,
    workspacePath: workspace,
    monitorsDirExists: true,
    monitors: [],
    invalidCount: 0,
    duplicateIds: [],
    parseErrors: [],
    leadSessions: [session],
    hasLeadSession: true,
    codexDelivery: [
      {
        hostSessionId: session.hostSessionId,
        attachment: 'shared daemon' as const,
        delivery: 'push available' as const,
        turnState: 'active' as const,
        verifiedAt: new Date().toISOString(),
      },
    ],
  };
  vi.mocked(doctorReportClient).mockResolvedValue(report);
  mockedDiagnose.mockRejectedValue(
    new DaemonConnectionError('one diagnosis failed'),
  );
  vi.spyOn(heartbeatRegistry, 'readTransportHeartbeatsResult').mockReturnValue({
    records: [],
    newerSchemaPresent: false,
    readFailed: false,
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const prior = process.exitCode;
  try {
    await doctorCommand.parseAsync(
      ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
      { from: 'user' },
    );
    const result = JSON.parse(String(log.mock.lastCall?.[0]));
    expect(result.daemon.running).toBe(true);
    expect(result.codexDelivery[0].route).toBe('unverified');
    expect(result.deliveryWillReachThisSession).toBe('unverified');
    expect(result.deliverable).toBe(false);
    expect(
      result.pipelineProblems.map((entry: { code: string }) => entry.code),
    ).toContain('delivery-diagnosis-unavailable');
  } finally {
    process.exitCode = prior;
    log.mockRestore();
    vi.restoreAllMocks();
  }
});

it('refreshes after a diagnosis connection failure and drops the closed lead', async () => {
  const workspace = tmpdir();
  const session = { ...leadSession('closing'), adapter: 'codex' };
  const report = {
    generatedAt: new Date(),
    monitorsDir: workspace,
    workspacePath: workspace,
    monitorsDirExists: true,
    monitors: [],
    invalidCount: 0,
    duplicateIds: [],
    parseErrors: [],
    hasLeadSession: true,
  };
  vi.mocked(doctorReportClient)
    .mockResolvedValueOnce({ ...report, leadSessions: [session] })
    .mockResolvedValueOnce({
      ...report,
      leadSessions: [{ ...session, status: 'dormant' }],
    });
  mockedDiagnose.mockRejectedValue(
    new DaemonConnectionError('diagnosis connection closed'),
  );
  vi.spyOn(heartbeatRegistry, 'readTransportHeartbeatsResult').mockReturnValue({
    records: [],
    newerSchemaPresent: false,
    readFailed: false,
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const prior = process.exitCode;
  try {
    await doctorCommand.parseAsync(
      ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
      { from: 'user' },
    );
    const result = JSON.parse(String(log.mock.lastCall?.[0]));
    expect(vi.mocked(doctorReportClient)).toHaveBeenCalledTimes(2);
    expect(result.daemon.running).toBe(true);
    expect(result.leadSession).toBe(false);
    expect(result.pipelineProblems).toEqual([]);
    expect(
      result.checks.find(
        (entry: { name: string }) => entry.name === 'delivery-verdict',
      ).status,
    ).toBe('idle');
  } finally {
    process.exitCode = prior;
    log.mockRestore();
    vi.restoreAllMocks();
  }
});

it.each(['connection lost', 'timeout', 'unexpected error'] as const)(
  'fails when the final snapshot %s after an empty live report',
  async (failure) => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'doctor-empty-'));
    writeLocalState(workspace, { enabled: true, socket: SOCKET });
    const report = {
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: [],
      hasLeadSession: false,
    };
    vi.mocked(doctorReportClient)
      .mockResolvedValueOnce(report)
      .mockRejectedValueOnce(
        failure === 'unexpected error'
          ? new Error(failure)
          : new DaemonConnectionError(failure),
      );
    vi.spyOn(
      heartbeatRegistry,
      'readTransportHeartbeatsResult',
    ).mockReturnValue({
      records: [],
      newerSchemaPresent: false,
      readFailed: false,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    process.exitCode = 0;
    try {
      await doctorCommand.parseAsync(
        [
          '--workspace',
          workspace,
          '--dir',
          workspace,
          '--socket',
          SOCKET,
          '--format',
          'json',
        ],
        { from: 'user' },
      );
      const result = JSON.parse(String(log.mock.lastCall?.[0]));
      expect(result.ok).toBe(false);
      expect(result.verdict).toContain('final recipient snapshot');
      expect(
        result.checks.find(
          (entry: { name: string }) => entry.name === 'delivery-verdict',
        ).status,
      ).toBe('fail');
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = prior;
      log.mockRestore();
      vi.restoreAllMocks();
      rmSync(workspace, { recursive: true, force: true });
    }
  },
);

it('keeps the no-daemon-at-start empty workspace idle', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'doctor-offline-'));
  writeLocalState(workspace, { enabled: true, socket: SOCKET });
  const report = {
    generatedAt: new Date(),
    monitorsDir: workspace,
    workspacePath: workspace,
    monitorsDirExists: true,
    monitors: [],
    invalidCount: 0,
    duplicateIds: [],
    parseErrors: [],
    leadSessions: [],
    hasLeadSession: false,
  };
  vi.mocked(doctorReportClient).mockRejectedValueOnce(
    new DaemonConnectionError('not running'),
  );
  vi.mocked(doctorReportInProcess).mockResolvedValueOnce(report);
  vi.spyOn(heartbeatRegistry, 'readTransportHeartbeatsResult').mockReturnValue({
    records: [],
    newerSchemaPresent: false,
    readFailed: false,
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const prior = process.exitCode;
  process.exitCode = 0;
  try {
    await doctorCommand.parseAsync(
      [
        '--workspace',
        workspace,
        '--dir',
        workspace,
        '--socket',
        SOCKET,
        '--format',
        'json',
      ],
      { from: 'user' },
    );
    const result = JSON.parse(String(log.mock.lastCall?.[0]));
    expect(result.ok).toBe(true);
    expect(
      result.checks.find(
        (entry: { name: string }) => entry.name === 'delivery-verdict',
      ).status,
    ).toBe('idle');
    expect(process.exitCode).toBe(0);
  } finally {
    process.exitCode = prior;
    log.mockRestore();
    vi.restoreAllMocks();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('drops a closed lead and its old failed diagnosis from the final verdict', async () => {
  const workspace = tmpdir();
  const session = { ...leadSession('closed'), adapter: 'codex' };
  const report = {
    generatedAt: new Date(),
    monitorsDir: workspace,
    workspacePath: workspace,
    monitorsDirExists: true,
    monitors: [],
    invalidCount: 0,
    duplicateIds: [],
    parseErrors: [],
    hasLeadSession: true,
  };
  vi.mocked(doctorReportClient)
    .mockResolvedValueOnce({ ...report, leadSessions: [session] })
    .mockResolvedValueOnce({
      ...report,
      leadSessions: [{ ...session, status: 'dormant' }],
    });
  mockedDiagnose.mockRejectedValue(new Error('old lead diagnosis failed'));
  vi.spyOn(heartbeatRegistry, 'readTransportHeartbeatsResult').mockReturnValue({
    records: [],
    newerSchemaPresent: false,
    readFailed: false,
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const prior = process.exitCode;
  try {
    await doctorCommand.parseAsync(
      ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
      { from: 'user' },
    );
    const result = JSON.parse(String(log.mock.lastCall?.[0]));
    expect(result.leadSession).toBe(false);
    expect(result.codexDelivery).toBeUndefined();
    expect(
      result.pipelineProblems.map((entry: { code: string }) => entry.code),
    ).not.toContain('delivery-diagnosis-unavailable');
    expect(
      result.checks.find(
        (entry: { name: string }) => entry.name === 'delivery-verdict',
      ).status,
    ).toBe('idle');
  } finally {
    process.exitCode = prior;
    log.mockRestore();
    vi.restoreAllMocks();
  }
});

it('requests a restart when the daemon rejects the final report method', async () => {
  const workspace = tmpdir();
  const session = leadSession('claude');
  const report = {
    generatedAt: new Date(),
    monitorsDir: workspace,
    workspacePath: workspace,
    monitorsDirExists: true,
    monitors: [],
    invalidCount: 0,
    duplicateIds: [],
    parseErrors: [],
    leadSessions: [session],
    hasLeadSession: true,
  };
  vi.mocked(doctorReportClient)
    .mockResolvedValueOnce(report)
    .mockRejectedValueOnce(new DaemonUnsupportedRequestError('unsupported'));
  mockedDiagnose.mockResolvedValue({
    sessionId: session.id,
    lifecycle: 'turn-idle',
    unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
    holds: [],
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const prior = process.exitCode;
  try {
    await doctorCommand.parseAsync(
      ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
      { from: 'user' },
    );
    const result = JSON.parse(String(log.mock.lastCall?.[0]));
    expect(result).toEqual({
      error: expect.stringMatching(
        /too old for workspace-scoped diagnostics.*restart/i,
      ),
      environment: expect.objectContaining({ findings: expect.any(Array) }),
    });
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = prior;
    log.mockRestore();
  }
});

it.skipIf(process.platform === 'win32')(
  'does not suggest chmod for a symlinked registry',
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'doctor-symlink-'));
    const previous = process.env['XDG_DATA_HOME'];
    process.env['XDG_DATA_HOME'] = root;
    const workspace = tmpdir();
    const session = leadSession('claude');
    mkdirSync(path.join(root, 'agentmonitors'), {
      recursive: true,
      mode: 0o700,
    });
    mkdirSync(path.join(root, 'target'), { mode: 0o700 });
    symlinkSync(
      path.join(root, 'target'),
      heartbeatRegistry.transportRegistryDir(),
    );
    vi.mocked(doctorReportClient).mockResolvedValue({
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: [session],
      hasLeadSession: true,
    });
    mockedDiagnose.mockResolvedValue({
      sessionId: session.id,
      lifecycle: 'turn-idle',
      unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
      holds: [],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    try {
      await doctorCommand.parseAsync(
        ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
        { from: 'user' },
      );
      const result = JSON.parse(String(log.mock.lastCall?.[0]));
      const problem = result.pipelineProblems.find(
        (entry: { code: string }) => entry.code === 'registry-unverified',
      );
      expect(problem.remediation).toContain('symlink');
      expect(problem.remediation).not.toContain('chmod');
    } finally {
      process.exitCode = prior;
      log.mockRestore();
      if (previous === undefined) delete process.env['XDG_DATA_HOME'];
      else process.env['XDG_DATA_HOME'] = previous;
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.each(['opened', 'closed'] as const)(
  'uses final recipients when a lead %s during diagnosis',
  async (change) => {
    const workspace = tmpdir();
    const a = { ...leadSession('a'), adapter: 'codex' };
    const b = { ...leadSession('b'), adapter: 'codex' };
    const report = {
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      hasLeadSession: true,
    };
    const aStatus = {
      hostSessionId: a.hostSessionId,
      attachment: 'shared daemon' as const,
      delivery: 'push available' as const,
      turnState: 'active' as const,
      verifiedAt: new Date().toISOString(),
    };
    const bStatus = {
      hostSessionId: b.hostSessionId,
      attachment: 'unknown' as const,
      delivery: 'push available' as const,
      turnState: 'active' as const,
      verifiedAt: new Date().toISOString(),
    };
    vi.mocked(doctorReportClient)
      .mockResolvedValueOnce({
        ...report,
        leadSessions: [a],
        codexDelivery: [aStatus],
      })
      .mockResolvedValueOnce({
        ...report,
        leadSessions:
          change === 'opened' ? [a, b] : [{ ...a, status: 'dormant' }, b],
        codexDelivery: change === 'opened' ? [aStatus, bStatus] : [bStatus],
      });
    mockedDiagnose.mockImplementation(async (id, lifecycle) => ({
      sessionId: id,
      lifecycle,
      unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
      holds: [],
    }));
    vi.spyOn(
      heartbeatRegistry,
      'readTransportHeartbeatsResult',
    ).mockReturnValue({
      records: [],
      newerSchemaPresent: false,
      readFailed: false,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    try {
      await doctorCommand.parseAsync(
        ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
        { from: 'user' },
      );
      const result = JSON.parse(String(log.mock.lastCall?.[0]));
      expect(
        result.codexDelivery.map(
          (row: { hostSessionId: string }) => row.hostSessionId,
        ),
      ).toEqual(
        change === 'opened'
          ? [a.hostSessionId, b.hostSessionId]
          : [b.hostSessionId],
      );
      expect(
        result.codexDelivery.find(
          (row: { hostSessionId: string }) =>
            row.hostSessionId === b.hostSessionId,
        ).route,
      ).toBe('unverified');
      expect(result.deliverable).toBe(false);
      if (change === 'closed') {
        expect(result.deliveryWillReachThisSession).toBe('unverified');
        expect(result.verdict).toContain('diagnosis');
        expect(result.verdict).not.toContain('no delivery transport');
        expect(
          result.pipelineProblems.find(
            (entry: { code: string }) =>
              entry.code === 'delivery-diagnosis-unavailable',
          ).detail,
        ).toContain('became active');
        expect(
          result.checks.find(
            (entry: { name: string }) => entry.name === 'delivery-verdict',
          ).remediation,
        ).toContain('Re-run');
      }
      expect(JSON.stringify(result)).toContain(
        'delivery-diagnosis-unavailable',
      );
    } finally {
      process.exitCode = prior;
      log.mockRestore();
      vi.restoreAllMocks();
    }
  },
);

it('refreshes Codex push status after the diagnosis calls complete', async () => {
  const workspace = tmpdir();
  writeLocalState(workspace, { enabled: true, socket: SOCKET });
  const session = { ...leadSession('codex'), adapter: 'codex' };
  const report = {
    generatedAt: new Date(),
    monitorsDir: workspace,
    workspacePath: workspace,
    monitorsDirExists: true,
    monitors: [],
    invalidCount: 0,
    duplicateIds: [],
    parseErrors: [],
    leadSessions: [session],
    hasLeadSession: true,
  };
  vi.mocked(doctorReportClient)
    .mockResolvedValueOnce({
      ...report,
      codexDelivery: [
        {
          hostSessionId: session.hostSessionId,
          attachment: 'shared daemon',
          delivery: 'push available',
          turnState: 'active',
          verifiedAt: new Date().toISOString(),
        },
      ],
    })
    .mockResolvedValueOnce({
      ...report,
      codexDelivery: [
        {
          hostSessionId: session.hostSessionId,
          attachment: 'shared daemon',
          delivery: 'push unavailable',
          reason: 'socket unreachable',
        },
      ],
    });
  mockedDiagnose.mockResolvedValue({
    sessionId: session.id,
    lifecycle: 'turn-idle',
    unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
    holds: [],
  });
  vi.spyOn(heartbeatRegistry, 'readTransportHeartbeatsResult').mockReturnValue({
    records: [],
    newerSchemaPresent: false,
    readFailed: false,
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const prior = process.exitCode;
  try {
    await doctorCommand.parseAsync(
      ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
      { from: 'user' },
    );
    const result = JSON.parse(String(log.mock.lastCall?.[0]));
    expect(vi.mocked(doctorReportClient)).toHaveBeenCalledTimes(2);
    expect(result.codexDelivery[0]).toMatchObject({
      route: 'nothing delivering',
      reason: 'socket unreachable',
    });
    expect(result.deliverable).toBe(false);
  } finally {
    process.exitCode = prior;
    log.mockRestore();
    vi.restoreAllMocks();
  }
});

it.skipIf(process.platform === 'win32').each(['codex', 'claude-code'])(
  'reports an uninspectable registry rather than an absent %s hook',
  async (adapter) => {
    const workspace = tmpdir();
    const dataRoot = mkdtempSync(path.join(tmpdir(), 'doctor-registry-'));
    const previous = process.env['XDG_DATA_HOME'];
    process.env['XDG_DATA_HOME'] = dataRoot;
    const session = { ...leadSession(adapter), adapter };
    heartbeatRegistry.writeTransportHeartbeat({
      transport: 'hook',
      workspacePath: workspace,
      socketPath: SOCKET,
      hostSessionId: session.hostSessionId,
      sessionId: session.id,
      ...(adapter === 'codex' ? { adapter: 'codex' } : {}),
    });
    const registry = heartbeatRegistry.transportRegistryDir();
    chmodSync(registry, 0o755);
    vi.mocked(doctorReportClient).mockResolvedValue({
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: [session],
      hasLeadSession: true,
    });
    mockedDiagnose.mockResolvedValue({
      sessionId: session.id,
      lifecycle: 'turn-idle',
      unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
      holds: [],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    try {
      await doctorCommand.parseAsync(
        ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
        { from: 'user' },
      );
      const result = JSON.parse(String(log.mock.lastCall?.[0]));
      expect(result.verdict).toContain('unverified');
      expect(result.deliveryWillReachThisSession).toBe('unverified');
      expect(
        result.transports.find(
          (entry: { name: string }) => entry.name === 'hook',
        ).configured,
      ).toBeNull();
      expect(result.verdict).not.toContain('no delivery transport');
      expect(
        result.checks.find(
          (check: { name: string }) => check.name === 'delivery-verdict',
        ).status,
      ).toBe('fail');
      expect(JSON.stringify(result)).toContain(registry);
      expect(JSON.stringify(result)).toContain('0755');
      expect(JSON.stringify(result)).toContain('chmod 700');
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = prior;
      log.mockRestore();
      if (previous === undefined) delete process.env['XDG_DATA_HOME'];
      else process.env['XDG_DATA_HOME'] = previous;
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

it('retains Codex hook and unused Claude channel guidance with newer heartbeat evidence', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'doctor-codex-schema-'));
  const priorDataHome = process.env['XDG_DATA_HOME'];
  const priorExit = process.exitCode;
  process.env['XDG_DATA_HOME'] = workspace;
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    writeLocalState(workspace, { enabled: true, socket: SOCKET });
    const registry = heartbeatRegistry.transportRegistryDir();
    ensurePrivateDir(registry);
    writeFileSync(path.join(registry, 'newer.json'), '{"schemaVersion":99}');
    expect(heartbeatRegistry.readTransportHeartbeatsResult().readFailed).toBe(
      false,
    );

    const session = { ...leadSession('codex'), adapter: 'codex' };
    vi.mocked(doctorReportClient).mockResolvedValue({
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: [session],
      hasLeadSession: true,
    });
    mockedDiagnose.mockResolvedValue({
      sessionId: session.id,
      lifecycle: 'turn-idle',
      unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
      holds: [],
    });

    await doctorCommand.parseAsync(
      ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
      { from: 'user' },
    );

    const output = String(log.mock.lastCall?.[0]);
    expect(output).not.toContain('registry-unverified');
    const result = JSON.parse(output) as {
      checks: { name: string; remediation?: string }[];
    };
    expect
      .soft(
        result.checks.find((check) => check.name === 'transport:hook')
          ?.remediation,
      )
      .toContain('agentmonitors hook deliver --host codex');
    expect
      .soft(
        result.checks.find((check) => check.name === 'transport:channel')
          ?.remediation,
      )
      .toBe('The Claude channel is not used by Codex sessions.');
    expect(output.match(/heartbeat-newer-schema/g)).toHaveLength(1);
  } finally {
    process.exitCode = priorExit;
    log.mockRestore();
    if (priorDataHome === undefined) delete process.env['XDG_DATA_HOME'];
    else process.env['XDG_DATA_HOME'] = priorDataHome;
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('directs the failed mixed-workspace verdict to the uncovered Claude lead', async () => {
  const workspace = tmpdir();
  writeLocalState(workspace, { enabled: true, socket: SOCKET });
  const codex = { ...leadSession('codex'), adapter: 'codex' };
  const claude = leadSession('claude');
  vi.mocked(doctorReportClient).mockResolvedValue({
    generatedAt: new Date(),
    monitorsDir: workspace,
    workspacePath: workspace,
    monitorsDirExists: true,
    monitors: [],
    invalidCount: 0,
    duplicateIds: [],
    parseErrors: [],
    leadSessions: [codex, claude],
    hasLeadSession: true,
    codexDelivery: [
      {
        hostSessionId: codex.hostSessionId,
        attachment: 'shared daemon',
        delivery: 'push available',
        turnState: 'active',
        verifiedAt: new Date().toISOString(),
      },
    ],
  });
  vi.spyOn(heartbeatRegistry, 'readTransportHeartbeatsResult').mockReturnValue({
    records: [],
    newerSchemaPresent: false,
    readFailed: false,
  });
  mockedDiagnose.mockResolvedValue({
    sessionId: codex.id,
    lifecycle: 'turn-idle',
    unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
    holds: [],
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const exitCode = process.exitCode;
  try {
    await doctorCommand.parseAsync(
      ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
      { from: 'user' },
    );
    const result = JSON.parse(String(log.mock.lastCall?.[0]));
    const verdict = result.checks.find(
      (check: { name: string }) => check.name === 'delivery-verdict',
    );
    expect(verdict.status).toBe('fail');
    expect(verdict.remediation).toContain('Claude');
    expect(verdict.remediation).toContain(claude.hostSessionId);
    expect(verdict.remediation).not.toContain('Codex');
  } finally {
    process.exitCode = exitCode;
    log.mockRestore();
    vi.restoreAllMocks();
  }
});

it('judges a hook lease when the registry is read, not at the report time', async () => {
  const workspace = tmpdir();
  const session = { ...leadSession('codex'), adapter: 'codex' };
  const now = Date.now();
  vi.mocked(doctorReportClient).mockResolvedValue({
    generatedAt: new Date(now - 5000),
    monitorsDir: workspace,
    workspacePath: workspace,
    monitorsDirExists: true,
    monitors: [],
    invalidCount: 0,
    duplicateIds: [],
    parseErrors: [],
    leadSessions: [session],
    hasLeadSession: true,
    codexDelivery: [
      {
        hostSessionId: session.hostSessionId,
        attachment: 'unknown',
        delivery: 'push unavailable',
      },
    ],
  });
  vi.spyOn(heartbeatRegistry, 'readTransportHeartbeatsResult').mockReturnValue({
    newerSchemaPresent: false,
    readFailed: false,
    records: [
      {
        schemaVersion: 1,
        transport: 'hook',
        pid: 1,
        cliPath: '',
        execPath: '',
        version: 'test',
        home: os.homedir(),
        dataRoot: resolveDataRoot(),
        workspacePath: workspace,
        socketPath: SOCKET,
        hostSessionId: session.hostSessionId,
        sessionId: session.id,
        startedAt: new Date(now - 5000).toISOString(),
        updatedAt: new Date(now - 5000).toISOString(),
        ttlMs: 2000,
      },
    ],
  });
  mockedDiagnose.mockResolvedValue({
    sessionId: session.id,
    lifecycle: 'turn-idle',
    unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
    holds: [],
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const exitCode = process.exitCode;
  try {
    await doctorCommand.parseAsync(
      ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
      { from: 'user' },
    );
    const result = JSON.parse(String(log.mock.lastCall?.[0]));
    expect(result.codexDelivery[0].route).toBe('nothing delivering');
    expect(result.deliverable).toBe(false);
  } finally {
    process.exitCode = exitCode;
    log.mockRestore();
    vi.restoreAllMocks();
  }
});

it.each(['push', 'hook'] as const)(
  'revokes a live %s route when the daemon disconnects during diagnosis',
  async (route) => {
    const workspace = tmpdir();
    const session = { ...leadSession('codex'), adapter: 'codex' };
    vi.mocked(doctorReportClient)
      .mockResolvedValueOnce({
        generatedAt: new Date(),
        monitorsDir: workspace,
        workspacePath: workspace,
        monitorsDirExists: true,
        monitors: [],
        invalidCount: 0,
        duplicateIds: [],
        parseErrors: [],
        leadSessions: [session],
        hasLeadSession: true,
        codexDelivery: [
          {
            hostSessionId: session.hostSessionId,
            attachment: 'shared daemon',
            delivery: route === 'push' ? 'push available' : 'push unavailable',
            turnState: 'active',
            verifiedAt: new Date().toISOString(),
          },
        ],
      })
      .mockRejectedValueOnce(new DaemonConnectionError('daemon disconnected'));
    const now = new Date().toISOString();
    vi.spyOn(
      heartbeatRegistry,
      'readTransportHeartbeatsResult',
    ).mockReturnValue({
      newerSchemaPresent: false,
      readFailed: false,
      records:
        route === 'hook'
          ? [
              {
                schemaVersion: 1,
                transport: 'hook',
                pid: 1,
                cliPath: '',
                execPath: '',
                version: 'test',
                home: os.homedir(),
                dataRoot: resolveDataRoot(),
                workspacePath: workspace,
                socketPath: SOCKET,
                hostSessionId: session.hostSessionId,
                sessionId: session.id,
                startedAt: now,
                updatedAt: now,
                ttlMs: 60000,
              },
            ]
          : [],
    });
    mockedDiagnose.mockRejectedValue(new DaemonConnectionError('disconnected'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const exitCode = process.exitCode;
    try {
      await doctorCommand.parseAsync(
        ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
        { from: 'user' },
      );
      const result = JSON.parse(String(log.mock.lastCall?.[0]));
      expect(result.daemon.running).toBe(false);
      expect(result.codexDelivery[0].route).toBe('nothing delivering');
      expect(
        result.checks.find(
          (check: { name: string }) => check.name === 'daemon-reachable',
        ).status,
      ).toBe('fail');
    } finally {
      process.exitCode = exitCode;
      log.mockRestore();
      vi.restoreAllMocks();
    }
  },
);

/**
 * `gatherDeliveryDiagnoses` — issue #425 review, round 4.
 *
 * Regression: a thrown `hook.diagnose` call (e.g. `DaemonUnsupportedRequestError`
 * from a daemon that predates it) used to be swallowed with a bare `continue`,
 * leaving the returned diagnosis list indistinguishable from "checked, nothing
 * suppressed". `computeTransportHealth` then reported `deliverable: true` even
 * though the suppression check never actually ran for that session — a false
 * green. This now surfaces as `unavailableSessionIds`, which `doctor` threads
 * into `computeTransportHealth` as an explicit advisory (transport-health.test.ts
 * covers the resulting verdict).
 *
 * Round 5: `gatherDeliveryDiagnoses` now takes the caller's lead-session list
 * directly rather than the whole `MonitorDoctorReport` — the caller
 * (`doctorCommand`) is responsible for filtering to ACTIVE sessions before
 * calling in, the same active set used for `computeTransportHealth`'s
 * `leadHostSessionIds` and every gate in `buildChecks`. Diagnosing a dormant
 * session's suppression state would otherwise either hang the RPC on a
 * session with no live host process to answer, or spuriously flag it
 * unavailable and force `deliverable: false` for a session nobody is asking
 * about anymore.
 *
 * @see ../../../docs/specs/006-agent-integration.md §12 (transport health)
 */

vi.mock('../runtime-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime-client.js')>();
  return {
    ...actual,
    diagnoseHookDeliveryClient: vi.fn(),
    doctorReportClient: vi.fn(),
    doctorReportInProcess: vi.fn(),
  };
});

const mockedDiagnose = vi.mocked(diagnoseHookDeliveryClient);

afterEach(() => {
  mockedDiagnose.mockReset();
  vi.mocked(doctorReportClient).mockReset();
  vi.mocked(doctorReportInProcess).mockReset();
});

describe('Codex delivery route output', () => {
  it('reports embedded Desktop and override causes and remedies in text and JSON', async () => {
    const workspace = tmpdir();
    const desktop = { ...leadSession('desktop'), adapter: 'codex' as const };
    const override = { ...leadSession('override'), adapter: 'codex' as const };
    const reason =
      'thread not loaded: the hook session ID was not listed on the shared control socket.';
    const desktopFix =
      'Open a CLI session with codex without override flags, or use codex --remote unix://.';
    const overrideFix =
      'Start codex without override flags, or use codex --remote unix://.';
    vi.mocked(doctorReportClient).mockResolvedValue({
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: [desktop, override],
      hasLeadSession: true,
      codexDelivery: [
        {
          hostSessionId: desktop.hostSessionId,
          attachment: 'unknown',
          delivery: 'push unavailable',
          reason,
          hostMode: hostModeForRoute({ kind: 'desktop', flags: [] }, reason),
        },
        {
          hostSessionId: override.hostSessionId,
          attachment: 'unknown',
          delivery: 'push unavailable',
          reason,
          hostMode: hostModeForRoute(
            { kind: 'tui', flags: ['-c', '--enable'] },
            reason,
          ),
        },
      ],
    });
    mockedDiagnose.mockRejectedValue(new Error('Hook diagnosis unavailable'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const exitCode = process.exitCode;
    try {
      await doctorCommand.parseAsync(
        ['--workspace', workspace, '--socket', SOCKET, '--format', 'text'],
        { from: 'user' },
      );
      const text = String(log.mock.lastCall?.[0]);
      expect(text).toContain(
        `Codex "host-desktop": unverified.\n  Host mode: embedded (Desktop).\n  ${desktopFix}`,
      );
      expect(text).toContain(
        `Codex "host-override": unverified.\n  Host mode: embedded (-c, --enable).\n  ${overrideFix}`,
      );
      await doctorCommand.parseAsync(
        ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
        { from: 'user' },
      );
      expect(JSON.parse(String(log.mock.lastCall?.[0])).codexDelivery).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            hostSessionId: 'host-desktop',
            route: 'unverified',
            hostMode: { mode: 'embedded', cause: 'Desktop', fix: desktopFix },
          }),
          expect.objectContaining({
            hostSessionId: 'host-override',
            route: 'unverified',
            hostMode: {
              mode: 'embedded',
              cause: '-c, --enable',
              fix: overrideFix,
            },
          }),
        ]),
      );
    } finally {
      process.exitCode = exitCode;
      log.mockRestore();
    }
  });
  it.each(['push available', 'push unavailable', 'unverified'] as const)(
    'reports idle and wake availability when the daemon route is %s',
    async (route) => {
      const workspace = tmpdir();
      writeLocalState(workspace, { enabled: true, socket: SOCKET });
      const session: AgentSessionRecord = {
        ...leadSession('codex'),
        adapter: 'codex',
      };
      const delivery = route === 'unverified' ? 'push unavailable' : route;
      const attachment = route === 'unverified' ? 'unknown' : 'shared daemon';
      const verificationFailure =
        'The loaded thread workspace did not match the session workspace.';
      const reason =
        route === 'unverified'
          ? 'Live control binding verification is unavailable.'
          : route === 'push unavailable'
            ? verificationFailure
            : undefined;
      vi.mocked(doctorReportClient).mockResolvedValue({
        generatedAt: new Date(),
        monitorsDir: workspace,
        workspacePath: workspace,
        monitorsDirExists: true,
        monitors: [],
        invalidCount: 0,
        duplicateIds: [],
        parseErrors: [],
        leadSessions: [session],
        hasLeadSession: true,
        ...(route === 'unverified'
          ? {}
          : {
              codexDelivery: [
                {
                  hostSessionId: session.hostSessionId,
                  attachment,
                  delivery,
                  hostMode: { mode: 'shared-daemon' },
                  turnState: 'active',
                  verifiedAt: new Date().toISOString(),
                  ...(reason ? { reason } : {}),
                },
              ],
            }),
      });
      mockedDiagnose.mockResolvedValue({
        sessionId: session.id,
        lifecycle: 'turn-idle',
        unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
        holds: [],
      });
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const exitCode = process.exitCode;
      try {
        await doctorCommand.parseAsync(
          ['--workspace', workspace, '--socket', SOCKET, '--format', 'text'],
          { from: 'user' },
        );
        expect(log).toHaveBeenLastCalledWith(
          expect.stringContaining(
            `Codex "host-codex": ${delivery === 'push available' ? 'app-server push' : 'nothing delivering'}.`,
          ),
        );
        expect(log).toHaveBeenLastCalledWith(
          expect.stringContaining(
            `  Host mode: ${route === 'unverified' ? 'unknown' : 'shared-daemon'}`,
          ),
        );
        expect(log).toHaveBeenLastCalledWith(
          expect.stringContaining('codex-workspace-hooks'),
        );
        expect(log).toHaveBeenLastCalledWith(
          expect.stringContaining(
            'Idle delivery goes through hooks. wake-on-delivery has no effect on Codex 0.172.0.',
          ),
        );
        expect(log).toHaveBeenLastCalledWith(
          expect.stringContaining('Push is active-turn-only.'),
        );
        if (reason) {
          expect(log).toHaveBeenLastCalledWith(
            expect.stringContaining(`\n  ${reason}`),
          );
        }

        await doctorCommand.parseAsync(
          ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
          { from: 'user' },
        );
        expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({
          codexDelivery: [
            {
              hostSessionId: 'host-codex',
              hostMode: {
                mode: route === 'unverified' ? 'unknown' : 'shared-daemon',
              },
              pushScope: 'active-turn-only',
              route:
                delivery === 'push available'
                  ? 'app-server push'
                  : 'nothing delivering',
              idleDelivery: 'hooks',
              wakeOnDelivery: 'no effect on Codex 0.172.0',
              ...(reason ? { reason } : {}),
            },
          ],
        });
      } finally {
        process.exitCode = exitCode;
        log.mockRestore();
      }
    },
  );
});

function leadSession(id: string): AgentSessionRecord {
  return {
    id,
    adapter: 'claude-code',
    hostSessionId: `host-${id}`,
    agentIdentity: 'claude',
    role: 'lead',
    hookStatePath: `/tmp/${id}.json`,
    status: 'active',
    baselineAt: new Date('2026-07-19T11:00:00.000Z'),
    lastActiveAt: new Date('2026-07-19T11:00:00.000Z'),
    createdAt: new Date('2026-07-19T11:00:00.000Z'),
    updatedAt: new Date('2026-07-19T11:00:00.000Z'),
  };
}

const SOCKET = '/tmp/agentmonitors-doctor-test.sock';

describe('gatherDeliveryDiagnoses', () => {
  it('requests each diagnosis for the workspace being inspected', async () => {
    mockedDiagnose.mockImplementation((sessionId, lifecycle) =>
      Promise.resolve({
        sessionId,
        lifecycle,
        unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
        holds: [],
      }),
    );
    await gatherDeliveryDiagnoses(
      [leadSession('session-a')],
      SOCKET,
      '/workspace-a',
    );
    expect(mockedDiagnose).toHaveBeenCalledWith(
      'session-a',
      'turn-interruptible',
      SOCKET,
      '/workspace-a',
    );
    expect(mockedDiagnose).toHaveBeenCalledWith(
      'session-a',
      'turn-idle',
      SOCKET,
      '/workspace-a',
    );
  });

  it('collects a diagnosis for every lead session at both lifecycles', async () => {
    mockedDiagnose.mockImplementation((sessionId, lifecycle) =>
      Promise.resolve({
        sessionId,
        lifecycle,
        unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
        holds: [],
      }),
    );

    const result = await gatherDeliveryDiagnoses(
      [leadSession('session-a')],
      SOCKET,
    );

    expect(result.diagnoses).toHaveLength(2);
    expect(result.unavailableSessionIds).toEqual([]);
  });

  it('records the session id as unavailable when a lifecycle diagnosis throws, instead of silently dropping it', async () => {
    mockedDiagnose.mockImplementation((sessionId, lifecycle) => {
      if (lifecycle === 'turn-idle') {
        return Promise.reject(
          new Error('daemon does not support hook.diagnose'),
        );
      }
      return Promise.resolve({
        sessionId,
        lifecycle,
        unreadCounts: { low: 0, normal: 0, high: 0, total: 0 },
        holds: [],
      });
    });

    const result = await gatherDeliveryDiagnoses(
      [leadSession('session-a')],
      SOCKET,
    );

    // The successful lifecycle's diagnosis is still collected...
    expect(result.diagnoses).toHaveLength(1);
    expect(result.diagnoses[0]?.lifecycle).toBe('turn-interruptible');
    // ...but the session is flagged, not silently treated as "no suppression".
    expect(result.unavailableSessionIds).toEqual(['session-a']);
  });

  it('lists each affected session exactly once even if both lifecycles fail', async () => {
    mockedDiagnose.mockRejectedValue(
      new Error('daemon unreachable mid-report'),
    );

    const result = await gatherDeliveryDiagnoses(
      [leadSession('session-a')],
      SOCKET,
    );

    expect(result.diagnoses).toEqual([]);
    expect(result.unavailableSessionIds).toEqual(['session-a']);
  });

  it('returns no unavailable sessions when there are no lead sessions', async () => {
    const result = await gatherDeliveryDiagnoses([], SOCKET);
    expect(result.diagnoses).toEqual([]);
    expect(result.unavailableSessionIds).toEqual([]);
  });
});

it.each([
  { activity: '2026-07-19T12:30:00.000Z', warns: true },
  { activity: '2026-07-19T11:00:00.000Z', warns: false },
])(
  'warns about a suspended session only for activity after its suspension ($activity)',
  async ({ activity, warns }) => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'doctor-suspended-'));
    vi.stubEnv('XDG_DATA_HOME', workspace);
    writeLocalState(workspace, { enabled: true, socket: SOCKET });
    vi.mocked(doctorReportClient).mockResolvedValue({
      generatedAt: new Date(),
      monitorsDir: workspace,
      workspacePath: workspace,
      monitorsDirExists: true,
      monitors: [],
      invalidCount: 0,
      duplicateIds: [],
      parseErrors: [],
      leadSessions: [
        {
          ...leadSession('paused'),
          status: 'suspended',
          suspendedAt: new Date('2026-07-19T12:00:00.000Z'),
          suspensionExpiresAt: new Date('2026-07-26T12:00:00.000Z'),
          lastActiveAt: new Date(activity),
        },
      ],
      hasLeadSession: true,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const prior = process.exitCode;
    onTestFinished(() => {
      process.exitCode = prior;
      log.mockRestore();
      vi.unstubAllEnvs();
      rmSync(workspace, { recursive: true, force: true });
    });
    await doctorCommand.parseAsync(['--workspace', workspace, '--json'], {
      from: 'user',
    });
    const { checks } = JSON.parse(String(log.mock.lastCall?.[0])) as {
      checks: { name: string; detail: string }[];
    };
    const warning = checks.find(
      (check) => check.name === 'suspended-session-activity',
    );
    if (warns) {
      expect(warning?.detail).toContain('Warning:');
      expect(warning?.detail).toContain('host-paused');
      expect(warning?.detail).toContain('claude --resume');
    } else {
      expect(warning).toBeUndefined();
    }
  },
);
