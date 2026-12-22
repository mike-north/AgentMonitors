import type {
  JsonSchema,
  ObservationContext,
  ObservationResult,
  ObservationSource,
} from '@agentmonitors/core';

// Re-exported so API Extractor can resolve the default export's type — and
// the core types its interface shape transitively references — from this
// package's own entry point, instead of flagging ae-forgotten-export
// warnings in the checked-in API report.
export type {
  ChangeKind,
  JsonSchema,
  Observation,
  ObservationContext,
  ObservationExecution,
  ObservationResult,
  SourceHealthProblem,
  ObservationSource,
  Urgency,
} from '@agentmonitors/core';

const scopeSchema: JsonSchema = {
  type: 'object',
  properties: {
    label: {
      type: 'string',
      description: 'Human-readable label for the schedule',
    },
  },
};

const source: ObservationSource = {
  name: 'schedule',
  defaultPollMs: 300_000,
  scopeSchema,

  observe(
    config: Record<string, unknown>,
    context: ObservationContext = { now: new Date() },
  ): Promise<ObservationResult> {
    const cron = config['cron'];
    const timezone =
      typeof config['timezone'] === 'string' ? config['timezone'] : 'UTC';
    const label =
      typeof config['label'] === 'string' ? config['label'] : undefined;
    // Preserve legacy trigger identity and metadata (003 §4).
    const metadata = typeof cron === 'string' ? { cron, timezone } : {};
    const title =
      label ??
      (typeof cron === 'string'
        ? `Scheduled trigger: ${cron}`
        : 'Scheduled trigger');
    return Promise.resolve({
      observations: [
        {
          title,
          summary: title,
          payload: metadata,
          objectKey: typeof cron === 'string' ? cron : 'tick',
          queryScope: metadata,
          snapshot: {
            ...metadata,
            triggeredAt: context.now.toISOString(),
          },
        },
      ],
    });
  },
};

export default source;
