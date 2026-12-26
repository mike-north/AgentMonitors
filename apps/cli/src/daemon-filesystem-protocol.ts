import { z } from 'zod';
import type { MonitorFileAccess, ObservationResult } from '@agentmonitors/core';

const channelBindingSchema = z.object({
  workspacePath: z.string(),
  socketPath: z.string(),
});
export type ChannelBinding = z.infer<typeof channelBindingSchema>;

export interface ChannelAliasResult {
  matches: number[];
  mismatches: number[];
}

export const MAX_CHANNEL_ALIAS_RECORDS = 256;
export const filesystemRequest = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('scan'), path: z.string() }),
  z.object({ kind: z.literal('parse'), path: z.string() }),
  z.object({ kind: z.literal('stat'), path: z.string() }),
  z.object({
    kind: z.literal('channel-bindings'),
    records: z.array(channelBindingSchema).max(MAX_CHANNEL_ALIAS_RECORDS),
    binding: channelBindingSchema,
  }),
  // Bundled filesystem source observation (008 §3.4). The helper runs the
  // same source package the daemon would otherwise run in process.
  z.object({
    kind: z.literal('observe'),
    source: z.literal('file-fingerprint'),
    config: z.record(z.string(), z.unknown()),
    context: z.object({
      previousState: z.unknown().optional(),
      now: z.date(),
      workspacePath: z.string().optional(),
    }),
  }),
]);

export type FilesystemRequest = z.infer<typeof filesystemRequest>;

export interface FilesystemResults {
  scan: Awaited<ReturnType<MonitorFileAccess['scan']>>;
  parse: Awaited<ReturnType<MonitorFileAccess['parse']>>;
  stat: Awaited<ReturnType<MonitorFileAccess['stat']>>;
  'channel-bindings': ChannelAliasResult;
  observe: ObservationResult;
}

/**
 * Argument with which a parent asks its helper to report that it has started.
 * A daemon still running across a package upgrade forks the new worker without
 * it and rejects any message it did not ask for.
 */
export const HELPER_ANNOUNCE_START_FLAG = '--announce-start';

/** A helper's first message when asked, sent once it can take a request. */
export const filesystemStarted = z.object({ started: z.literal(true) });

// Only the packaged helper can send results. Validate the envelope here;
// parser data is produced by the same core version on both ends. Any job may
// report progress; only a scan's progress carries an outcome.
export const filesystemProgress = z.object({
  progress: z.literal(true),
  outcome: z.unknown().optional(),
});
export const filesystemReply = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    value: z.unknown().refine((value) => value !== undefined),
    abandon: z.boolean().optional(),
  }),
  // `code` and `stack` keep a source error diagnosable after it crosses IPC.
  z.object({
    ok: z.literal(false),
    error: z.string(),
    code: z.string().optional(),
    stack: z.string().optional(),
  }),
]);
