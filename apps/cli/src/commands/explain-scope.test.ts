/** A live explain report requires confirmation from the selected daemon. */
import { expect, it, vi } from 'vitest';

vi.mock('../runtime-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-client.js')>()),
  explainMonitorClient: vi.fn(),
  explainMonitorInProcess: vi.fn(),
}));
import {
  UnconfirmedWorkspaceScopeError,
  explainMonitorClient,
  explainMonitorInProcess,
} from '../runtime-client.js';
import { monitorTestCommand } from './monitor-test.js';

it('exits with a restart error when the daemon cannot confirm explain scope', async () => {
  vi.mocked(explainMonitorClient).mockRejectedValueOnce(
    new UnconfirmedWorkspaceScopeError(),
  );
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const previousExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    await monitorTestCommand.parseAsync([
      'node',
      'monitor',
      'explain',
      'local',
      '--workspace',
      '/a',
      '--dir',
      '/a/monitors',
      '--socket',
      '/selected.sock',
      '--format',
      'json',
    ]);
    expect.soft(process.exitCode).toBe(1);
    expect.soft(explainMonitorInProcess).not.toHaveBeenCalled();
    expect(output.mock.calls).toEqual([
      [
        expect.stringMatching(
          /too old for workspace-scoped diagnostics.*restart/i,
        ),
      ],
    ]);
    expect(JSON.parse(String(output.mock.lastCall?.[0]))).toHaveProperty(
      'error',
    );
  } finally {
    process.exitCode = previousExitCode;
    output.mockRestore();
  }
});
