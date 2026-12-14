/** The macOS process-table deadline bounds missing evidence, not slow successful reads when disabled. */
import { execFile } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { readDarwinProcessTable } from './process-table.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

/** Model a ps response after six seconds and Node's configured subprocess timeout. */
function slowPs(): void {
  vi.mocked(execFile).mockImplementation((_file, _args, options, callback) => {
    if (
      typeof options !== 'object' ||
      options === null ||
      typeof callback !== 'function'
    )
      throw new Error('Expected ps options and callback');
    const timeout = options.timeout;
    const deadline = timeout
      ? setTimeout(() => callback(new Error('timed out'), '', ''), timeout)
      : undefined;
    setTimeout(() => {
      clearTimeout(deadline);
      callback(null, '123 123 Wed Nov 11 10:00:00 2026\n', '');
    }, 6_000);
    return {} as ReturnType<typeof execFile>;
  });
}

it('accepts a slow ps response when its deadline is disabled', async () => {
  vi.useFakeTimers();
  slowPs();
  const reading = readDarwinProcessTable({ timeoutMs: null });
  await vi.advanceTimersByTimeAsync(6_000);
  await expect(reading).resolves.toMatchObject({
    supported: true,
    processes: [{ pid: 123 }],
  });
});

it('reports unavailable evidence when the default ps deadline expires', async () => {
  vi.useFakeTimers();
  slowPs();
  const reading = readDarwinProcessTable();
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(reading).resolves.toMatchObject({
    supported: false,
    reason: expect.stringMatching(/timed out/),
  });
});
