/** Record every runtime call made through the daemon-facing wrapper. */
import { describe, expect, it } from 'vitest';
import { observeRuntime } from './parity-runtime-observer.js';
import { assertTransportEvidence } from './parity-transport-evidence.js';

describe('parity runtime observer', () => {
  it('records arbitrary methods, arguments, return values and thrown errors', () => {
    const runtime = {
      value: 4,
      inspect(amount: number) {
        return this.value + amount;
      },
      futureMethod() {
        throw new Error('preview failed');
      },
    };
    const observer = observeRuntime(runtime);
    expect(observer.runtime.inspect(3)).toBe(7);
    expect(() => observer.runtime.futureMethod()).toThrow('preview failed');
    expect(observer.calls).toEqual([
      { method: 'inspect', args: [3], outcome: 'returned', value: 7 },
      {
        method: 'futureMethod',
        args: [],
        outcome: 'threw',
        error: expect.objectContaining({ message: 'preview failed' }),
      },
    ]);
    const failure = observer.calls.find((call) => call.outcome === 'threw');
    if (!failure || failure.outcome !== 'threw')
      throw new Error('Expected a recorded failure');
    expect(() =>
      assertTransportEvidence({
        stage: 'deliver',
        stderr: '',
        evaluated: true,
        evaluationComplete: false,
        runtimeFailure: { method: failure.method, error: failure.error },
        outputVisible: false,
        reservationOffered: false,
        committed: false,
      }),
    ).toThrow('runtime call failed: futureMethod: preview failed');
  });
  it('records asynchronous completion and rejection without swallowing either', async () => {
    const observer = observeRuntime({
      async good() {
        return 8;
      },
      async bad() {
        throw new Error('failed');
      },
    });
    await expect(observer.runtime.good()).resolves.toBe(8);
    await expect(observer.runtime.bad()).rejects.toThrow('failed');
    expect(observer.calls).toEqual([
      { method: 'good', args: [], outcome: 'returned', value: 8 },
      {
        method: 'bad',
        args: [],
        outcome: 'threw',
        error: expect.objectContaining({ message: 'failed' }),
      },
    ]);
  });
  it('records arrival before an asynchronous call completes', async () => {
    let finish!: (value: number) => void;
    const observer = observeRuntime({
      pending: () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    });
    const result = observer.runtime.pending();
    expect(observer.calls).toEqual([
      { method: 'pending', args: [], outcome: 'pending' },
    ]);
    finish(9);
    await expect(result).resolves.toBe(9);
    expect(observer.calls).toEqual([
      { method: 'pending', args: [], outcome: 'returned', value: 9 },
    ]);
  });
});
