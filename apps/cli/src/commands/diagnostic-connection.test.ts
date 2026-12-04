/** Live diagnostics can use local state only before the request is sent. */
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../doctor-environment.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../doctor-environment.js')>();
  return {
    ...original,
    environmentSystem: {
      ...original.environmentSystem,
      lookup: () => undefined,
      readFile: () => '#!/usr/bin/env node\n',
      realpath: (file: string) => file,
    },
  };
});

const requests = vi.hoisted(() => [] as string[]);

vi.mock('node:net', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:net')>();
  const { EventEmitter } = await import('node:events');

  /** A connected peer records the request and closes without sending a reply. */
  class DiagnosticSocket extends EventEmitter {
    connect(socket: string): this {
      queueMicrotask(() => {
        if (socket === '/selected.sock') {
          this.emit('connect');
        } else {
          const code = socket === '/refused.sock' ? 'ECONNREFUSED' : 'ENOENT';
          this.emit('error', new Error(`connect ${code} ${socket}`));
        }
      });
      return this;
    }

    write(line: string): boolean {
      const { method } = JSON.parse(line) as { method: string };
      requests.push(method);
      queueMicrotask(() => this.emit('close'));
      return true;
    }

    setTimeout(): this {
      return this;
    }

    setEncoding(): this {
      return this;
    }

    destroy(): this {
      return this;
    }
  }

  return {
    ...original,
    default: { ...original.default, Socket: DiagnosticSocket },
  };
});

vi.mock('../runtime-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-client.js')>()),
  explainMonitorInProcess: vi.fn(),
  doctorReportInProcess: vi.fn(),
}));

vi.mock('../codex-hook-check.js', () => ({
  checkCodexHooks: () => ({
    name: 'codex-workspace-hooks',
    status: 'skip',
    detail: '',
  }),
}));

import {
  doctorReportInProcess,
  explainMonitorInProcess,
} from '../runtime-client.js';
import { doctorCommand } from './doctor.js';
import { monitorTestCommand } from './monitor-test.js';

const workspace = '/workspace-a';
const monitorsDir = '/workspace-a/monitors';

async function diagnose(
  method: 'monitor.explain' | 'doctor.report',
  socket: string,
) {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const previousExitCode = process.exitCode;
  process.exitCode = 0;
  const flags = [
    '--workspace',
    workspace,
    '--dir',
    monitorsDir,
    '--socket',
    socket,
    '--format',
    'json',
  ];
  try {
    if (method === 'monitor.explain') {
      await monitorTestCommand.parseAsync(['explain', 'local', ...flags], {
        from: 'user',
      });
    } else {
      await doctorCommand.parseAsync(flags, { from: 'user' });
    }
    return {
      exitCode: process.exitCode,
      report: JSON.parse(String(output.mock.lastCall?.[0])),
    };
  } finally {
    output.mockRestore();
    process.exitCode = previousExitCode;
  }
}

function serveLocalData(): void {
  vi.mocked(explainMonitorInProcess).mockResolvedValue({
    monitorId: 'local',
    generatedAt: new Date(0),
    stages: [],
    verdict: {
      stage: 'definition',
      status: 'failure',
      reason: 'Missing monitor',
    },
    observations: [],
    events: [],
    projections: [],
    leadSessions: [],
  });
  vi.mocked(doctorReportInProcess).mockResolvedValue({
    workspacePath: workspace,
    monitorsDir,
    generatedAt: new Date(0),
    monitorsDirExists: true,
    monitors: [],
    invalidCount: 0,
    duplicateIds: [],
    parseErrors: [],
    leadSessions: [],
    hasLeadSession: false,
  });
}

afterEach(() => {
  vi.clearAllMocks();
  requests.length = 0;
});

it.each(['monitor.explain', 'doctor.report'] as const)(
  '%s exits with an error when the selected daemon closes after receiving the request',
  async (method) => {
    serveLocalData();
    const result = await diagnose(method, '/selected.sock');
    expect(requests).toEqual([method]);
    expect.soft(explainMonitorInProcess).not.toHaveBeenCalled();
    expect.soft(doctorReportInProcess).not.toHaveBeenCalled();
    expect(result).toEqual({
      exitCode: 1,
      report: {
        error: expect.stringMatching(
          /selected daemon did not reply.*request was sent/i,
        ),
        ...(method === 'doctor.report'
          ? {
              environment: expect.objectContaining({
                findings: expect.any(Array),
              }),
            }
          : {}),
      },
    });
  },
);

it.each(['/refused.sock', '/missing.sock'])(
  'reads local data when %s is unreachable before sending',
  async (socket) => {
    serveLocalData();
    const explain = await diagnose('monitor.explain', socket);
    const doctor = await diagnose('doctor.report', socket);
    expect(requests).toEqual([]);
    expect(explainMonitorInProcess).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ workspacePath: workspace }),
      expect.any(String),
    );
    expect(doctorReportInProcess).toHaveBeenCalledExactlyOnceWith(
      { monitorsDir, workspacePath: workspace },
      expect.any(String),
    );
    expect(explain.report).toMatchObject({ monitorId: 'local' });
    expect(doctor.report).toMatchObject({
      workspace,
      daemon: { running: false },
    });
  },
);
