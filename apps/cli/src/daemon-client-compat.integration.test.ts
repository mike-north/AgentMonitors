import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MonitorExplainReport } from '@agentmonitors/core';
import { expect, it, vi } from 'vitest';
import {
  callDaemon,
  createDaemonServer,
  resolveSocketPath,
} from './daemon-ipc.js';
import { writeLocalState } from './local-state.js';
import { createRuntime } from './runtime.js';
import { decodeToon, renderToon } from './toon-format.js';

interface Request {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

async function withDaemonPeer(
  responses: Record<string, unknown>,
  run: (root: string, socketPath: string, requests: Request[]) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), 'am-compat-'));
  const socketPath = resolveSocketPath(path.join(root, 'daemon.sock'));
  const requests: Request[] = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline)) as Request;
      requests.push(request);
      socket.end(
        `${JSON.stringify({
          id: request.id,
          ...(Object.hasOwn(responses, request.method)
            ? { result: responses[request.method] }
            : { error: `Unexpected request: ${request.method}` }),
        })}\n`,
      );
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    await run(root, socketPath, requests);
  } finally {
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}

const execute = promisify(execFile);
const cliPath = path.resolve(__dirname, '../dist/index.cjs');
const timestamp = '2026-01-02T03:04:05.000Z';

it.each([
  ['SessionStart', 'post-compact', 'recap'],
  ['UserPromptSubmit', 'turn-interruptible', 'delivery'],
] as const)(
  'surfaces and commits a reservation from a 0.13.1 daemon on %s',
  async (hookEvent, lifecycle, mode) => {
    const claim = {
      sessionId: 'session',
      lifecycle,
      mode,
      urgency: 'normal',
      message: 'Legacy reservation reminder.',
      unreadCounts: { low: 0, normal: 1, high: 0, total: 1 },
      events: [],
    };
    await withDaemonPeer(
      {
        ping: { ok: true },
        'session.list': [
          {
            id: claim.sessionId,
            adapter: 'claude-code',
            hostSessionId: 'host-session',
            agentIdentity: 'claude-code',
            role: 'lead',
            status: 'active',
            hookStatePath: 'hook-state.json',
            baselineAt: timestamp,
            lastActiveAt: timestamp,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        ],
        'hook.preview': [],
        'hook.previewReminder': { reminder: null },
        'hook.reserve': { reservationId: 'legacy-lease', claim },
        'hook.commit': claim,
      },
      async (root, socketPath, requests) => {
        writeLocalState(root, { enabled: true, socket: socketPath });
        const child = execute(
          process.execPath,
          [
            cliPath,
            'hook',
            'deliver',
            '--socket',
            socketPath,
            '--format',
            'text',
          ],
          { cwd: root, timeout: 5_000 },
        );
        child.child.stdin?.end(
          JSON.stringify({
            session_id: 'host-session',
            cwd: root,
            hook_event_name: hookEvent,
          }),
        );
        const { stdout } = await child;
        expect(stdout).toContain(claim.message);
        if (lifecycle === 'turn-interruptible') {
          expect(requests.map(({ method }) => method)).toEqual(
            expect.arrayContaining(['hook.preview', 'hook.previewReminder']),
          );
        }
        expect(
          requests.find(({ method }) => method === 'hook.reserve')?.params,
        ).toMatchObject({ sessionId: claim.sessionId, lifecycle });
        expect(
          requests
            .filter(({ method }) => method === 'hook.commit')
            .map(({ params }) => params['reservationId']),
        ).toEqual(['legacy-lease']);
        expect(requests.map(({ method }) => method)).not.toContain(
          'hook.release',
        );
      },
    );
  },
);

it('prints live monitor history timestamps as ISO UTC under a non-UTC time zone', async () => {
  await withDaemonPeer(
    {
      'history.list': [
        {
          id: 'history-row',
          monitorId: 'heartbeat',
          workspacePath: null,
          sourceName: 'schedule',
          observationData: {},
          result: 'triggered',
          createdAt: timestamp,
        },
      ],
    },
    async (root, socketPath, requests) => {
      const { stdout } = await execute(
        process.execPath,
        [
          cliPath,
          'monitor',
          'history',
          '--socket',
          socketPath,
          '--format',
          'text',
        ],
        {
          cwd: root,
          env: { ...process.env, TZ: 'America/Los_Angeles' },
          timeout: 5_000,
        },
      );
      expect(stdout.trim()).toBe(
        `${timestamp}  triggered   heartbeat  (schedule)`,
      );
      expect(requests.map(({ method }) => method)).toEqual(['history.list']);
    },
  );
});

it.each(['json', 'toon'] as const)(
  'preserves live monitor explain field order in %s',
  async (format) => {
    const root = mkdtempSync(path.join(tmpdir(), 'am-explain-order-'));
    const monitorsDir = path.join(root, 'monitors');
    const monitorDir = path.join(monitorsDir, 'heartbeat');
    const filePath = path.join(monitorDir, 'MONITOR.md');
    const socketPath = resolveSocketPath(path.join(root, 'daemon.sock'));
    const runtime = createRuntime(':memory:', undefined, undefined, root);
    const explain = vi.spyOn(runtime, 'explainMonitor');
    const server = createDaemonServer({ runtime, socketPath });

    try {
      mkdirSync(monitorDir, { recursive: true });
      writeFileSync(
        filePath,
        "---\nname: Heartbeat\nwatch:\n  type: schedule\n  cron: '0 0 * * *'\n  timezone: UTC\nurgency: normal\n---\nRecord the heartbeat.\n",
      );
      await server.listen();
      const { stdout } = await execute(
        process.execPath,
        [
          cliPath,
          'monitor',
          'explain',
          'heartbeat',
          '--dir',
          monitorsDir,
          '--socket',
          socketPath,
          '--format',
          format,
        ],
        { cwd: root, timeout: 5_000 },
      );
      expect(explain).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ monitorId: 'heartbeat', monitorsDir }),
      );
      const report = (
        format === 'json' ? JSON.parse(stdout) : decodeToon(stdout)
      ) as { monitor: Record<string, unknown> };
      expect(report.monitor).toEqual({
        id: 'heartbeat',
        displayName: 'Heartbeat',
        filePath,
        sourceName: 'schedule',
        urgency: 'normal',
      });
      expect(Object.keys(report.monitor)).toEqual([
        'id',
        'displayName',
        'filePath',
        'sourceName',
        'urgency',
      ]);
    } finally {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it('preserves wire key order and the retry presentation order in populated explain JSON and TOON', async () => {
  const at = new Date(timestamp);
  const retries = {
    pending: 1,
    terminal: 0,
    bytes: 512,
    records: [
      {
        id: 'retry-1',
        status: 'pending' as const,
        attemptCount: 1,
        nextAttemptAt: at,
        lastError: 'Materialization failed.',
        createdAt: at,
        updatedAt: at,
      },
    ],
  };
  const report: MonitorExplainReport = {
    monitorId: 'heartbeat',
    generatedAt: at,
    monitor: {
      id: 'heartbeat',
      displayName: 'Heartbeat',
      filePath: '/workspace/monitors/heartbeat/MONITOR.md',
      sourceName: 'schedule',
      urgency: 'normal',
    },
    stages: [
      {
        id: 'materialization',
        label: 'Materialization',
        status: 'pending',
        reason: 'One observation is retained for retry.',
        details: retries,
      },
    ],
    verdict: {
      status: 'pending',
      stage: 'materialization',
      reason: 'One observation is retained for retry.',
    },
    observations: [
      {
        id: 'observation-1',
        monitorId: 'heartbeat',
        workspacePath: '/workspace',
        sourceName: 'schedule',
        observationData: {
          period: 'daily',
          sample: { value: 42, units: 'ms' },
        },
        result: 'triggered',
        createdAt: at,
      },
    ],
    events: [
      {
        id: 'event-1',
        workspacePath: '/workspace',
        monitorId: 'heartbeat',
        sourceName: 'schedule',
        urgency: 'normal',
        title: 'Heartbeat',
        body: 'Record the heartbeat.',
        summary: 'Scheduled check',
        payload: { period: 'daily' },
        snapshotMetadata: { source: 'schedule' },
        snapshotText: null,
        diffText: null,
        objectKey: null,
        baselineStrategy: 'incremental',
        wakeOnDelivery: false,
        queryScope: {},
        tags: ['heartbeat'],
        createdAt: at,
        definitionFingerprint: 'fingerprint-1',
        acquiredAt: at,
      },
    ],
    projections: [
      {
        eventId: 'event-1',
        sessionId: 'session-1',
        sessionRole: 'lead',
        sessionStatus: 'active',
        workspacePath: '/workspace',
        deliveryState: 'claimed',
        createdAt: at,
        firstNotifiedAt: at,
      },
    ],
    leadSessions: [
      {
        id: 'session-1',
        adapter: 'codex',
        hostSessionId: 'host-1',
        agentIdentity: 'codex',
        role: 'lead',
        workspacePath: '/workspace',
        hookStatePath: '/workspace/hook-state.json',
        transportBinding: {
          controlSocketPath: '/workspace/control.sock',
          threadId: 'thread-1',
        },
        status: 'active',
        baselineAt: at,
        lastActiveAt: at,
        lastRecapAt: at,
        createdAt: at,
        updatedAt: at,
      },
    ],
    materializationRetries: retries,
  };
  // The CLI has always placed lastError after the timestamps in both copies.
  const presentedRetries = {
    pending: 1,
    terminal: 0,
    bytes: 512,
    records: [
      {
        id: 'retry-1',
        status: 'pending',
        attemptCount: 1,
        nextAttemptAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastError: 'Materialization failed.',
      },
    ],
  };
  const presentedReport = {
    ...report,
    stages: report.stages.map((stage) => ({
      ...stage,
      details: presentedRetries,
    })),
    materializationRetries: presentedRetries,
  };

  const workspacePath = path.resolve('workspace');
  const wireReport = { ...report, workspacePath };
  await withDaemonPeer(
    { 'monitor.explain': wireReport },
    async (root, socketPath, requests) => {
      const decoded = await callDaemon(
        'monitor.explain',
        { monitorId: 'heartbeat', monitorsDir: root, workspacePath },
        { socketPath },
      );
      expect(JSON.stringify(decoded)).toBe(JSON.stringify(wireReport));
      const expected = {
        json: JSON.stringify(presentedReport, null, 2),
        toon: renderToon(presentedReport),
      };
      for (const format of ['json', 'toon'] as const) {
        const { stdout } = await execute(
          process.execPath,
          [
            cliPath,
            'monitor',
            'explain',
            'heartbeat',
            '--workspace',
            workspacePath,
            '--socket',
            socketPath,
            '--format',
            format,
          ],
          { cwd: root, timeout: 5_000 },
        );
        expect.soft(stdout, format).toBe(`${expected[format]}\n`);
      }
      expect(requests.map(({ method }) => method)).toEqual([
        'monitor.explain',
        'monitor.explain',
        'monitor.explain',
      ]);
    },
  );
});

it.each([
  ['rearm', 'rearmed', 'pending', 0, timestamp, null],
  ['skip', 'skipped', 'terminal', 5, null, 'Materialization failed.'],
] as const)(
  'preserves the retry presentation order in %s JSON and TOON',
  async (action, outcome, status, attemptCount, nextAttemptAt, lastError) => {
    const method = `retry.${action}`;
    const retry = {
      id: 'retry-1',
      status,
      attemptCount,
      nextAttemptAt,
      lastError,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await withDaemonPeer(
      { [method]: { outcome, retry } },
      async (root, socketPath, requests) => {
        const result = {
          action,
          outcome,
          monitorId: 'heartbeat',
          workspacePath: root,
          via: 'daemon',
          retry: {
            id: 'retry-1',
            status,
            attemptCount,
            nextAttemptAt,
            createdAt: timestamp,
            updatedAt: timestamp,
            lastError,
          },
        };
        const expected = {
          json: JSON.stringify(result, null, 2),
          toon: renderToon(result),
        };
        for (const format of ['json', 'toon'] as const) {
          const { stdout } = await execute(
            process.execPath,
            [
              cliPath,
              'monitor',
              'retry',
              action,
              'heartbeat',
              'retry-1',
              '--workspace',
              root,
              '--socket',
              socketPath,
              '--format',
              format,
            ],
            { cwd: root, timeout: 5_000 },
          );
          expect.soft(stdout, format).toBe(`${expected[format]}\n`);
        }
        expect(requests.map((request) => request.method)).toEqual([
          method,
          method,
        ]);
      },
    );
  },
);
