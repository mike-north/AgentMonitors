import { z } from 'zod';
import type { MonitorFileAccess } from '@agentmonitors/core';

const channelBindingSchema = z.object({
  workspacePath: z.string(),
  socketPath: z.string(),
});
export type ChannelBinding = z.infer<typeof channelBindingSchema>;

export interface ChannelAliasResult {
  matches: number[];
  /** The remaining candidates were deferred without a binding decision. */
  examined: number;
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
]);

export type FilesystemRequest = z.infer<typeof filesystemRequest>;

export interface FilesystemResults {
  scan: Awaited<ReturnType<MonitorFileAccess['scan']>>;
  parse: Awaited<ReturnType<MonitorFileAccess['parse']>>;
  stat: Awaited<ReturnType<MonitorFileAccess['stat']>>;
  'channel-bindings': ChannelAliasResult;
}

// Only the packaged helper can send results. Validate the envelope here;
// parser data is produced by the same core version on both ends.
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
  z.object({ ok: z.literal(false), error: z.string() }),
]);
