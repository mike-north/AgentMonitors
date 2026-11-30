/** Reject hook results that lack a completed runtime evaluation. */
import { z } from 'zod';
import type { IRuntimeCall } from './parity-runtime-observer.js';

/** Associate visible delivery with the last matching reservation decision, including a resize. @internal */
export function reservationEvidence(
  calls: IRuntimeCall[],
  sessionId: string | undefined,
  lifecycle: string,
): Pick<
  ITransportEvidence,
  'evaluationComplete' | 'reservationOffered' | 'committed'
> {
  const reserve =
    sessionId === undefined
      ? undefined
      : [...calls]
          .reverse()
          .find(
            (call) =>
              call.method === 'reserveDelivery' &&
              call.args[0] === sessionId &&
              call.args[1] === lifecycle,
          );
  const reservationOffered =
    reserve?.outcome === 'returned' && reserve.value !== null;
  const reservationId =
    reserve?.outcome === 'returned'
      ? z.object({ reservationId: z.string() }).safeParse(reserve.value).data
          ?.reservationId
      : undefined;
  const commit =
    reservationId === undefined
      ? undefined
      : calls.find(
          (call) =>
            call.method === 'commitDelivery' && call.args[0] === reservationId,
        );
  return {
    evaluationComplete: reserve?.outcome === 'returned',
    reservationOffered,
    committed: commit?.outcome === 'returned' && commit.value !== null,
  };
}

/** Evidence and diagnostics for one installed hook invocation. @internal */
export interface ITransportEvidence {
  stage: 'deliver' | 'start' | 'end';
  stderr: string;
  evaluated: boolean;
  evaluationComplete: boolean;
  runtimeFailure?: { method: string; error: unknown };
  outputVisible: boolean;
  reservationOffered: boolean;
  committed: boolean;
}

/** Do not interpret output when a transport failure or missing evaluation obscures it. @internal */
export function assertTransportEvidence(evidence: ITransportEvidence): void {
  const failed = /daemon not reachable|\bdeadline\b/i.test(evidence.stderr);
  if (evidence.runtimeFailure) {
    const { method, error } = evidence.runtimeFailure;
    throw new Error(
      `runtime call failed: ${method}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!evidence.evaluated) {
    throw new Error(
      `transport did not reach the runtime: ${evidence.stage}: ${evidence.stderr || '(no diagnostic)'}`,
    );
  }
  if (evidence.outputVisible && !evidence.committed) {
    throw new Error('delivery not committed after visible output');
  }
  if (!evidence.outputVisible && evidence.committed) {
    throw new Error('delivery committed without visible output');
  }
  if (!evidence.outputVisible && evidence.reservationOffered) {
    throw new Error('delivery reserved without visible output');
  }
  if (failed || !evidence.evaluationComplete) {
    throw new Error(
      `delivery evaluation did not complete: ${evidence.stage}: ${evidence.stderr}`,
    );
  }
}
