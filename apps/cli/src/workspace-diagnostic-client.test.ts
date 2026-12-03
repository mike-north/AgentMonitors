/** A new client must not trust a legacy daemon to have scoped its reply. */
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('./daemon-ipc.js', () => ({ callDaemon: vi.fn() }));
import { callDaemon } from './daemon-ipc.js';
import {
  diagnoseHookDeliveryClient,
  doctorReportClient,
  explainMonitorClient,
} from './runtime-client.js';

const call = vi.mocked(callDaemon);
beforeEach(() => call.mockReset());

it('requires scoped hook replies to confirm the requested workspace while allowing legacy unscoped calls', async () => {
  const old = {
    sessionId: 's',
    lifecycle: 'turn-idle',
    unreadCounts: { high: 0, normal: 0, low: 0, total: 0 },
    holds: [],
  };
  call.mockResolvedValue(old as never);
  await expect(
    diagnoseHookDeliveryClient('s', 'turn-idle', '/socket', '/a'),
  ).rejects.toThrow(/too old for workspace-scoped diagnostics.*restart/i);
  await expect(
    diagnoseHookDeliveryClient('s', 'turn-idle', '/socket'),
  ).resolves.toEqual(old);
  call.mockResolvedValue({ ...old, workspacePath: '/a' } as never);
  await expect(
    diagnoseHookDeliveryClient('s', 'turn-idle', '/socket', '/a'),
  ).resolves.toMatchObject({ workspacePath: '/a' });
});

it('rejects an unconfirmed explain reply', async () => {
  call.mockResolvedValue({ stages: [] } as never);
  await expect(
    explainMonitorClient(
      { monitorId: 'm', monitorsDir: '/a/monitors', workspacePath: '/a' },
      '/socket',
    ),
  ).rejects.toThrow(/too old for workspace-scoped diagnostics.*restart/i);
});

it('rejects a doctor report for a different workspace', async () => {
  call.mockResolvedValue({ workspacePath: '/b', monitors: [] } as never);
  await expect(
    doctorReportClient(
      { monitorsDir: '/a/monitors', workspacePath: '/a' },
      '/socket',
    ),
  ).rejects.toThrow(/too old for workspace-scoped diagnostics.*restart/i);
});
