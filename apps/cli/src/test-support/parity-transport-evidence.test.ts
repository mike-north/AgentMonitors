/** Classify hook failures by the stage reached in the fixture runtime. */
import { describe, expect, it } from 'vitest';
import {
  assertTransportEvidence,
  reservationEvidence,
} from './parity-transport-evidence.js';
import type { IRuntimeCall } from './parity-runtime-observer.js';

const base = {
  stage: 'deliver' as const,
  stderr: '',
  evaluated: true,
  evaluationComplete: true,
  outputVisible: false,
  reservationOffered: false,
  committed: false,
};

describe('parity transport evidence', () => {
  it.each([true, false])(
    'checks the resized reservation commit (committed: %s)',
    (commitB) => {
      const calls: IRuntimeCall[] = [
        {
          method: 'reserveDelivery',
          args: ['lead', 'turn-interruptible'],
          outcome: 'returned',
          value: { reservationId: 'A' },
        },
        {
          method: 'releaseDelivery',
          args: ['A'],
          outcome: 'returned',
          value: true,
        },
        {
          method: 'reserveDelivery',
          args: ['lead', 'turn-interruptible'],
          outcome: 'returned',
          value: { reservationId: 'B' },
        },
        {
          method: 'reserveDelivery',
          args: ['other', 'turn-interruptible'],
          outcome: 'returned',
          value: { reservationId: 'C' },
        },
        {
          method: 'commitDelivery',
          args: [commitB ? 'B' : 'A'],
          outcome: 'returned',
          value: {},
        },
      ];
      const evidence = reservationEvidence(calls, 'lead', 'turn-interruptible');
      const check = () =>
        assertTransportEvidence({ ...base, ...evidence, outputVisible: true });
      if (commitB) expect(check).not.toThrow();
      else expect(check).toThrow('delivery not committed after visible output');
    },
  );
  it('accepts an evaluated no-delivery decision', () => {
    expect(() => assertTransportEvidence(base)).not.toThrow();
  });
  it('accepts visible output after the matching commit', () => {
    expect(() =>
      assertTransportEvidence({
        ...base,
        outputVisible: true,
        reservationOffered: true,
        committed: true,
      }),
    ).not.toThrow();
  });
  it.each(['deliver', 'start', 'end'] as const)(
    'names the %s transport stage when no matching call occurred',
    (stage) => {
      expect(() =>
        assertTransportEvidence({
          ...base,
          stage,
          evaluated: false,
          stderr: 'quiet',
        }),
      ).toThrow(`transport did not reach the runtime: ${stage}`);
    },
  );
  it('reports a thrown runtime call before considering delivery output', () => {
    expect(() =>
      assertTransportEvidence({
        ...base,
        evaluated: false,
        runtimeFailure: {
          method: 'reserveDelivery',
          error: new Error('database unavailable'),
        },
      }),
    ).toThrow('runtime call failed: reserveDelivery: database unavailable');
  });
  it('reports visible output without a commit as a delivery failure', () => {
    expect(() =>
      assertTransportEvidence({
        ...base,
        outputVisible: true,
        reservationOffered: true,
      }),
    ).toThrow('delivery not committed after visible output');
  });
  it('reports a commit without visible output as a delivery failure', () => {
    expect(() =>
      assertTransportEvidence({
        ...base,
        committed: true,
        reservationOffered: true,
      }),
    ).toThrow('delivery committed without visible output');
  });
  it('reports an offered reservation without visible output as a delivery failure', () => {
    expect(() =>
      assertTransportEvidence({ ...base, reservationOffered: true }),
    ).toThrow('delivery reserved without visible output');
  });
  it('reports an incomplete evaluation after a runtime call as a delivery failure', () => {
    expect(() =>
      assertTransportEvidence({ ...base, evaluationComplete: false }),
    ).toThrow('delivery evaluation did not complete');
  });
  it.each([
    'daemon not reachable at socket',
    'Hook deadline reached',
    'deadline expired',
  ])(
    'reports diagnostics after an evaluation as delivery-stage failures: %s',
    (stderr) => {
      expect(() => assertTransportEvidence({ ...base, stderr })).toThrow(
        'delivery evaluation did not complete',
      );
    },
  );
  it('reports a deadline after visible output without a commit as a delivery failure', () => {
    expect(() =>
      assertTransportEvidence({
        ...base,
        stderr: 'Hook deadline reached',
        outputVisible: true,
        reservationOffered: true,
      }),
    ).toThrow('delivery not committed after visible output');
  });
});
