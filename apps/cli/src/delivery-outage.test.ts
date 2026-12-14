import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { hookDeliveryOutage } from './delivery-outage.js';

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
