import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { hookDeliveryOutage } from './delivery-outage.js';
import {
  workspaceRecordPath,
  writeWorkspaceRecord,
} from './workspace-daemon-record.js';

it('only clears the generation observed before the healthy attempt', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'outage-'));
  vi.stubEnv('XDG_DATA_HOME', workspace);
  try {
    const attempt = () =>
      hookDeliveryOutage(workspace, '/tmp/workspace.sock', 'claude', 'session');
    const staleSuccess = attempt();
    const write = vi.fn(async () => true);
    await attempt().report(write);
    staleSuccess.clear();
    await attempt().report(write);
    expect(write).toHaveBeenCalledOnce();

    attempt().clear();
    await attempt().report(write);
    expect(write).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('lets another route report when an unconfirmed claimant is gone', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'outage-'));
  vi.stubEnv('XDG_DATA_HOME', workspace);
  try {
    const attempt = () =>
      hookDeliveryOutage(workspace, '/tmp/workspace.sock', 'claude', 'session');
    const write = vi.fn(async () => true);
    let finish = (_result: boolean): void => undefined;
    const pending = attempt().report(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const dir = workspaceRecordPath(workspace, 'delivery-outages');
    const [name] = readdirSync(dir);
    if (!name) throw new Error('Missing pending claim');
    await attempt().report(write);
    expect(write).not.toHaveBeenCalled();

    writeWorkspaceRecord(path.join(dir, name), {
      nonce: 'stale',
      status: 'pending',
      pid: process.pid,
      start: 'previous-process-with-this-pid',
    });
    await attempt().report(write);
    finish(false);
    await pending;
    await attempt().report(write);
    expect(write).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  }
});
