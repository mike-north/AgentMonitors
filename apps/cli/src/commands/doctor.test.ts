import { tmpdir } from 'node:os';
import type { AgentSessionRecord } from '@agentmonitors/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  diagnoseHookDeliveryClient,
  doctorReportClient,
} from '../runtime-client.js';
import { doctorCommand, gatherDeliveryDiagnoses } from './doctor.js';
import { hostModeForRoute } from '../codex-host-mode.js';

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
  };
});

const mockedDiagnose = vi.mocked(diagnoseHookDeliveryClient);

afterEach(() => {
  mockedDiagnose.mockReset();
  vi.mocked(doctorReportClient).mockReset();
});

describe('Codex delivery route output', () => {
  it('reports embedded Desktop and override causes and remedies in text and JSON', async () => {
    const workspace = tmpdir();
    const desktop = { ...leadSession('desktop'), adapter: 'codex' as const };
    const override = { ...leadSession('override'), adapter: 'codex' as const };
    const reason =
      'The hook session ID was not listed on the shared control socket.';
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
          delivery: 'hooks only',
          reason,
          hostMode: hostModeForRoute({ kind: 'desktop', flags: [] }, reason),
        },
        {
          hostSessionId: override.hostSessionId,
          attachment: 'unknown',
          delivery: 'hooks only',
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
        `Codex "host-desktop": unknown, hooks only.\n  Host mode: embedded (Desktop).\n  ${desktopFix}`,
      );
      expect(text).toContain(
        `Codex "host-override": unknown, hooks only.\n  Host mode: embedded (-c, --enable).\n  ${overrideFix}`,
      );
      await doctorCommand.parseAsync(
        ['--workspace', workspace, '--socket', SOCKET, '--format', 'json'],
        { from: 'user' },
      );
      expect(JSON.parse(String(log.mock.lastCall?.[0])).codexDelivery).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            hostSessionId: 'host-desktop',
            delivery: 'hooks only',
            hostMode: { mode: 'embedded', cause: 'Desktop', fix: desktopFix },
          }),
          expect.objectContaining({
            hostSessionId: 'host-override',
            delivery: 'hooks only',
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
  it.each(['push available', 'hooks only', 'unverified'] as const)(
    'reports idle and wake availability when the daemon route is %s',
    async (route) => {
      const workspace = tmpdir();
      const session: AgentSessionRecord = {
        ...leadSession('codex'),
        adapter: 'codex',
      };
      const delivery = route === 'unverified' ? 'hooks only' : route;
      const attachment = route === 'unverified' ? 'unknown' : 'shared daemon';
      const verificationFailure =
        'The loaded thread workspace did not match the session workspace.';
      const reason =
        route === 'unverified'
          ? 'Live control binding verification is unavailable.'
          : route === 'hooks only'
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
                  ...(reason ? { reason } : {}),
                },
              ],
            }),
      });
      mockedDiagnose.mockRejectedValue(new Error('Hook diagnosis unavailable'));
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const exitCode = process.exitCode;
      try {
        await doctorCommand.parseAsync(
          ['--workspace', workspace, '--socket', SOCKET, '--format', 'text'],
          { from: 'user' },
        );
        expect(log).toHaveBeenLastCalledWith(
          expect.stringContaining(
            `Codex "host-codex": ${attachment}, ${delivery}.`,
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
              attachment,
              delivery,
              hostMode: {
                mode: route === 'unverified' ? 'unknown' : 'shared-daemon',
              },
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
