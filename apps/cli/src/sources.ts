import type {
  CommandProcessOwner,
  ObservationSource,
  SourceRegistry,
} from '@agentmonitors/core';
import fileFingerprint from '@agentmonitors/source-file-fingerprint';
import apiPoll from '@agentmonitors/source-api-poll';
import { createCommandPollSource } from '@agentmonitors/source-command-poll';
import schedule from '@agentmonitors/source-schedule';
import incomingChanges from '@agentmonitors/source-incoming-changes';
import type { IsolatedSourceObservation } from './daemon-filesystem.js';

/**
 * The file-fingerprint source with its observation moved behind the daemon's
 * killable filesystem boundary (008 §3.4). Name, schema and cadence are the
 * source's own; only where `observe()` runs changes.
 * @internal
 */
export function isolatedFileFingerprint(
  boundary: IsolatedSourceObservation,
): ObservationSource {
  const { name, scopeSchema, defaultPollMs, stateful } = fileFingerprint;
  return {
    name,
    scopeSchema,
    ...(defaultPollMs === undefined ? {} : { defaultPollMs }),
    ...(stateful === undefined ? {} : { stateful }),
    observe: (config, context) =>
      boundary.observe('file-fingerprint', config, context),
  };
}

/**
 * Register bundled sources, supplying crash ownership only to command execution.
 * A daemon also supplies its filesystem boundary for file observation.
 * @internal
 */
export function registerCoreSources(
  registry: SourceRegistry,
  commandOwner?: CommandProcessOwner,
  shutdownSignal?: AbortSignal,
  sourceFiles?: IsolatedSourceObservation,
): void {
  registry.register(
    sourceFiles ? isolatedFileFingerprint(sourceFiles) : fileFingerprint,
  );
  registry.register(apiPoll);
  registry.register(createCommandPollSource(commandOwner, shutdownSignal));
  registry.register(schedule);
  registry.register(incomingChanges);
}
