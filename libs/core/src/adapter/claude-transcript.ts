/**
 * Claude Code session-transcript evidence for channel delivery (006 §4.5.2).
 *
 * A channel push that resolves proves nothing: a host that loaded the channel
 * server without a channel listener drops the event and still reports success
 * (006 §12.6). Claude Code 2.1.335 records a received push as a meta user entry
 * with channel origin. Its message content carries the rendered
 * `<channel …>` tag and the push's unique delivery id. The separate queue
 * operations carry no delivery evidence.
 *
 * The transcript format is undocumented host behaviour, so everything that
 * knows its shape lives here in the Claude adapter, never in the runtime core.
 * This module is pure: it inspects bytes the caller has already read and
 * returns a verdict. It never opens files, and it keeps nothing it reads —
 * the only output is whether a matching entry was seen and how many bytes of
 * complete lines were consumed.
 *
 * Confirmation binds the entry to the host session, MCP server, and push.
 * Unrecognised shapes leave the monitor work eligible for hooks (PP1).
 *
 * @see ../../../../docs/specs/006-agent-integration.md §4.5.2
 */

import path from 'node:path';
import { z } from 'zod';

/**
 * The channel meta key whose value identifies one push. Claude Code renders
 * each meta entry as an attribute on the `<channel>` opening tag, which is
 * where {@link scanClaudeTranscriptForChannelPush} looks for it.
 */
export const CHANNEL_DELIVERY_ID_META_KEY = 'delivery_id';

/** What a channel push must be matched against. */
export interface ChannelPushConfirmationQuery {
  /** The fresh, per-push identifier the channel sent in its notification meta. */
  deliveryId: string;
  /** The Claude Code session the channel is bound to. */
  hostSessionId: string;
  /** The configured MCP server name, before any host-added plugin namespace. */
  serverName: string;
}

/** The outcome of scanning one slice of appended transcript bytes. */
export interface ChannelPushScanResult {
  /** A matching channel-origin user entry was found in a complete line. */
  confirmed: boolean;
  /**
   * Bytes of complete (newline-terminated) lines consumed from the start of
   * the slice. A trailing partial line is left unconsumed so the caller can
   * keep it until the host finishes writing it.
   */
  consumedBytes: number;
}

/**
 * Delivery identifiers are minted by the channel as lowercase hex. Restricting
 * the accepted shape keeps the attribute match exact: no escaping in the
 * rendered tag can ever change a value made only of these characters.
 */
const DELIVERY_ID_PATTERN = /^[0-9a-f]{16,64}$/;

/** Whether a string is a well-formed channel delivery identifier. */
export function isChannelDeliveryId(value: string): boolean {
  return DELIVERY_ID_PATTERN.test(value);
}

const NEWLINE = 0x0a;

/** Fields that distinguish host-rendered channel messages from user prompts. */
const channelEntry = z.object({
  type: z.literal('user'),
  isMeta: z.literal(true),
  sessionId: z.string(),
  origin: z.object({ kind: z.literal('channel'), server: z.string() }),
  message: z.object({ role: z.literal('user'), content: z.string() }),
});

/**
 * Claude Code records standalone servers by their configured name and adds
 * a plugin namespace to servers loaded through a plugin.
 */
function serverIdentityMatches(origin: string, configured: string): boolean {
  if (origin === configured) return true;
  const pluginPrefix = /^plugin:[^:]+:/.exec(origin);
  return (
    pluginPrefix !== null && origin.slice(pluginPrefix[0].length) === configured
  );
}

/**
 * Match the complete host wrapper and its exact source and delivery
 * attributes. Walk each quoted attribute so text inside a value or joined
 * to another token cannot supply evidence.
 */
function channelTagMatches(
  content: string,
  deliveryId: string,
  originServer: string,
): boolean {
  if (!content.startsWith('<channel ') || !content.endsWith('</channel>'))
    return false;
  const tagEnd = content.indexOf('>');
  if (tagEnd < 0) return false;
  const openingTag = content.slice(0, tagEnd).replace(/[ \t]+$/, '');
  const attribute = /[ \t]+([^\s"'=<>]+)="([^"\r\n]*)"/y;
  attribute.lastIndex = '<channel'.length;
  let foundId: string | undefined;
  let foundSource: string | undefined;
  while (attribute.lastIndex < openingTag.length) {
    const match = attribute.exec(openingTag);
    if (!match) return false;
    if (match[1] === CHANNEL_DELIVERY_ID_META_KEY) {
      if (foundId !== undefined) return false;
      foundId = match[2];
    } else if (match[1] === 'source') {
      if (foundSource !== undefined) return false;
      foundSource = match[2];
    }
  }
  return foundId === deliveryId && foundSource === originServer;
}

/**
 * Scan appended transcript bytes for the host's channel-origin user entry.
 *
 * Only complete lines containing the literal hex delivery id are parsed.
 * Transcript key order is immaterial.
 */
export function scanClaudeTranscriptForChannelPush(
  appended: Uint8Array,
  query: ChannelPushConfirmationQuery,
): ChannelPushScanResult {
  if (
    !isChannelDeliveryId(query.deliveryId) ||
    query.hostSessionId === '' ||
    query.serverName === ''
  ) {
    return { confirmed: false, consumedBytes: 0 };
  }
  const bytes = Buffer.from(
    appended.buffer,
    appended.byteOffset,
    appended.byteLength,
  );
  const needle = Buffer.from(query.deliveryId, 'ascii');
  let lineStart = 0;
  for (
    let lineEnd = bytes.indexOf(NEWLINE);
    lineEnd !== -1;
    lineEnd = bytes.indexOf(NEWLINE, lineStart)
  ) {
    const line = bytes.subarray(lineStart, lineEnd);
    if (line.includes(needle)) {
      let entry: unknown;
      try {
        entry = JSON.parse(line.toString('utf8'));
      } catch {
        entry = undefined;
      }
      const parsed = channelEntry.safeParse(entry);
      if (
        parsed.success &&
        parsed.data.sessionId === query.hostSessionId &&
        serverIdentityMatches(parsed.data.origin.server, query.serverName) &&
        channelTagMatches(
          parsed.data.message.content,
          query.deliveryId,
          parsed.data.origin.server,
        )
      ) {
        return { confirmed: true, consumedBytes: lineEnd + 1 };
      }
    }
    lineStart = lineEnd + 1;
  }
  return { confirmed: false, consumedBytes: lineStart };
}

/**
 * Whether a hook-supplied `transcript_path` is usable as this session's
 * confirmation source: absolute, and named `<hostSessionId>.jsonl`, which is
 * how Claude Code names a session's transcript. Anything else is treated as no
 * evidence source at all (the channel route stays unproven).
 */
export function isClaudeTranscriptPathForSession(
  transcriptPath: string,
  hostSessionId: string,
): boolean {
  if (hostSessionId === '' || !path.isAbsolute(transcriptPath)) return false;
  return path.basename(transcriptPath) === `${hostSessionId}.jsonl`;
}
