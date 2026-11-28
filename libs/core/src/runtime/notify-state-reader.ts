import { z } from 'zod';
import type { PolicyNotifyState } from './notify-policy.js';

const timestamp = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)));
// Older captures can lack delivery metadata. Release validates captured
// semantics separately, and diagnosis can still count incomplete envelopes.
const observations = z.array(
  z.custom<object>(
    (value) =>
      typeof value === 'object' && value !== null && !Array.isArray(value),
  ),
);
const notifyStateSchema = z.strictObject({
  policyKey: z.string().optional(),
  suppressedUntil: timestamp.optional(),
  rollupLastFiredMinute: z.number().int().optional(),
  pendingDebounce: z
    .strictObject({ dueAt: timestamp, observations })
    .optional(),
  pendingRollup: z.strictObject({ observations }).optional(),
  disposition: z
    .strictObject({
      monitorId: z.string(),
      disposition: z.enum(['discarded-on-cancel', 'discarded-on-retirement']),
      recordedAt: timestamp,
      observations: z.number().int().nonnegative(),
    })
    .optional(),
});

/** A scoped persisted-state diagnostic, independent of definition discovery. @internal */
export class InvalidNotifyStateError extends Error {
  constructor(
    readonly monitorId: string,
    readonly workspacePath: string | null,
    reason: string,
  ) {
    const workspace =
      workspacePath === null ? 'global scope' : JSON.stringify(workspacePath);
    super(
      `Invalid notify state for monitor ${JSON.stringify(monitorId)} in ${workspace}: ${reason}.`,
    );
    this.name = 'InvalidNotifyStateError';
  }
}

/** Read timing state without transforming accepted envelopes or their payloads. @internal */
export function readNotifyState(
  raw: string,
  monitorId: string,
  workspacePath: string | null,
): PolicyNotifyState {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new InvalidNotifyStateError(
      monitorId,
      workspacePath,
      'malformed JSON',
    );
  }
  const result = notifyStateSchema.safeParse(value);
  if (!result.success) {
    const path = result.error.issues[0]?.path.join('.');
    throw new InvalidNotifyStateError(
      monitorId,
      workspacePath,
      path
        ? `invalid shape at ${path}`
        : 'expected a notify state object with known fields',
    );
  }
  // Stored observations still contain serialized dates and may lack legacy
  // capture fields. Existing release paths validate and hydrate these envelopes.
  return value as PolicyNotifyState;
}

/** Check whether either persisted batch contains accepted work. @internal */
export function hasNotifyHold(state: PolicyNotifyState): boolean {
  return (
    (state.pendingDebounce?.observations.length ?? 0) > 0 ||
    (state.pendingRollup?.observations.length ?? 0) > 0
  );
}
