/** Stream envelopes and closed observation channels must not manufacture timeouts. */
import { describe, expect, it } from 'vitest';
import { observeBusy, observeIdle, streamObservation, waitUntil } from './claude-inbox.mjs';

describe('observation stream boundaries', () => {
  it('rejects non-envelopes and contradictory result status', () => {
    for (const frame of [null, [], 'text', {}, { type: 1 }, { type: 'result', subtype: 'error_during_execution', is_error: false }, { type: 'result', subtype: 'success', is_error: true }]) expect(() => streamObservation(frame, 'MARK')).toThrow();
  });
  it('ends a wait when stdout closes even while the process is still alive', async () => {
    const started = performance.now();
    expect(await waitUntil(() => false, { failed: false, exited: false, stdoutClosed: true }, 1000)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
  for (const marker of [false, true]) {
    it(`classifies an idle stdout EOF with marker=${marker}`, async () => {
      const target = { stdoutClosed: true, exited: false, failed: false, events: marker ? [{ kind: 'marker', at: 5 }] : [] };
      expect(await observeIdle(target, 0, 1, { wait: async () => false, cutoff: 10 })).toBe(marker ? 'marker-observed' : 'target-unavailable');
    });
    it(`classifies a busy stdout EOF with marker=${marker}`, async () => {
      const target = { stdoutClosed: true, exited: false, failed: false, events: [{ kind: 'turn-result', at: 2, isError: false }, ...(marker ? [{ kind: 'marker', at: 5 }] : [])] };
      const wait = async predicate => Boolean(predicate());
      const outcome = await observeBusy(target, 0, 1, 1, { wait, now: () => 10 });
      expect(outcome.status).toBe(marker ? 'marker-observed' : 'target-unavailable-before-marker');
    });
    it(`classifies stdout EOF before the busy turn completes with marker=${marker}`, async () => {
      const target = { stdoutClosed: true, exited: false, failed: false, events: marker ? [{ kind: 'marker', at: 5 }] : [] };
      const outcome = await observeBusy(target, 0, 0, 1, { wait: async () => false, now: () => 10 });
      expect(outcome).toMatchObject({ status: marker ? 'marker-observed' : 'target-unavailable-before-turn-end', turnStatus: 'target-unavailable' });
    });
  }
});
