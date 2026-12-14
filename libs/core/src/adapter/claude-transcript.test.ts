/**
 * Tests for the Claude Code transcript matcher that confirms a channel push
 * (006 §4.5.2, issue #535).
 *
 * Claude Code 2.1.335 writes a channel-origin user entry distinct from its
 * content-less queue operations.
 *
 * @see ../../../../docs/specs/006-agent-integration.md §4.5.2
 */
import { describe, expect, it } from 'vitest';
import {
  isChannelDeliveryId,
  isClaudeTranscriptPathForSession,
  scanClaudeTranscriptForChannelPush,
} from './claude-transcript.js';

const SESSION = '3c2a10ef-3447-4048-9c89-bfd3147cceb5';
const ID = '0123456789abcdef0123456789abcdef';
const OTHER_ID = 'fedcba9876543210fedcba9876543210';
const TS = '2026-07-22T17:05:48.034Z';
const SERVER = 'amprobe';

/** Match the host's field set and order, with synthetic session data. */
function channelEntry(content: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    parentUuid: 'parent',
    isSidechain: false,
    promptId: 'prompt',
    type: 'user',
    message: { role: 'user', content },
    isMeta: true,
    uuid: 'message',
    timestamp: TS,
    permissionMode: 'auto',
    origin: { kind: 'channel', server: SERVER },
    promptSource: 'system',
    queueSkipSlashCommands: true,
    sentAtMs: 1796314391078,
    turnOrigin: 'peer',
    turnPromptId: 'prompt',
    turnPosition: { promptIndex: 0, turnIndex: 1 },
    queueSkipAttachments: true,
    userType: 'external',
    entrypoint: 'cli',
    cwd: '/workspace',
    sessionId: SESSION,
    version: '2.1.335',
    gitBranch: 'HEAD',
    dataFlowOn: true,
    ...extra,
  });
}

function channelTag(attrs: string, body = 'AgentMon messages are available.') {
  return `<channel source="${SERVER}"${attrs}>\n${body}\n</channel>`;
}

function bytes(...lines: string[]): Uint8Array {
  return Buffer.from(lines.map((line) => `${line}\n`).join(''), 'utf8');
}

const query = { deliveryId: ID, hostSessionId: SESSION, serverName: SERVER };

describe('scanClaudeTranscriptForChannelPush (006 §4.5.2)', () => {
  it('confirms the host channel-origin user entry with the exact delivery_id', () => {
    const input = bytes(
      JSON.stringify({ type: 'user', message: { content: 'hi' } }),
      channelEntry(
        channelTag(` urgency="high" delivery_id="${ID}" event_count="1"`),
      ),
    );
    const result = scanClaudeTranscriptForChannelPush(input, query);
    expect(result.confirmed).toBe(true);
    expect(result.consumedBytes).toBe(input.length);
  });

  it('confirms the installed plugin using the host-qualified server identity', () => {
    const server = 'plugin:agentmonitors:agentmonitors';
    const input = bytes(
      channelEntry(
        `<channel source="${server}" delivery_id="${ID}">update</channel>`,
        { origin: { kind: 'channel', server } },
      ),
    );
    expect(
      scanClaudeTranscriptForChannelPush(input, {
        ...query,
        serverName: server,
      }).confirmed,
    ).toBe(true);
  });

  it.each([
    ['another plugin name', 'plugin:another-plugin:amprobe', false],
    ['an empty plugin name', 'plugin::amprobe', false],
    ['an extra namespace segment', 'plugin:another:plugin:amprobe', false],
    ['a different configured server', 'plugin:another:other', false],
  ] as const)(
    'checks the configured server with %s',
    (_case, server, expected) => {
      const input = bytes(
        channelEntry(
          `<channel source="${server}" delivery_id="${ID}">update</channel>`,
          { origin: { kind: 'channel', server } },
        ),
      );
      expect(scanClaudeTranscriptForChannelPush(input, query).confirmed).toBe(
        expected,
      );
    },
  );

  it.each([
    [
      'plugin:agentmonitors:agentmonitors',
      'plugin:agentmonitors:agentmonitors',
      true,
    ],
    ['plugin:agentmonitors:agentmonitors', 'plugin:other:agentmonitors', false],
    ['plugin:agentmonitors:agentmonitors', 'agentmonitors', false],
    ['agentmonitors', 'agentmonitors', true],
    ['agentmonitors', 'plugin:agentmonitors:agentmonitors', false],
  ] as const)(
    'matches configured identity %s against %s',
    (configured, server, expected) => {
      const input = bytes(
        channelEntry(
          `<channel source="${server}" delivery_id="${ID}">update</channel>`,
          { origin: { kind: 'channel', server } },
        ),
      );
      expect(
        scanClaudeTranscriptForChannelPush(input, {
          ...query,
          serverName: configured,
        }).confirmed,
      ).toBe(expected);
    },
  );

  it.each([
    ['missing source', `<channel delivery_id="${ID}">update</channel>`],
    [
      'different source',
      `<channel source="other" delivery_id="${ID}">update</channel>`,
    ],
    ['duplicate source', channelTag(` source="other" delivery_id="${ID}"`)],
    [
      'missing closing tag',
      `<channel source="${SERVER}" delivery_id="${ID}">update`,
    ],
  ] as const)('does not confirm a wrapper with %s', (_case, content) => {
    expect(
      scanClaudeTranscriptForChannelPush(bytes(channelEntry(content)), query)
        .confirmed,
    ).toBe(false);
  });

  it('does not confirm a channel entry for a different delivery_id', () => {
    const input = bytes(channelEntry(channelTag(` delivery_id="${OTHER_ID}"`)));
    expect(scanClaudeTranscriptForChannelPush(input, query).confirmed).toBe(
      false,
    );
  });

  it('does not confirm when the id is only a prefix of the attribute value', () => {
    const input = bytes(channelEntry(channelTag(` delivery_id="${ID}ff"`)));
    expect(scanClaudeTranscriptForChannelPush(input, query).confirmed).toBe(
      false,
    );
  });

  it('does not confirm a delivery_id that appears only in the event body', () => {
    const input = bytes(
      channelEntry(channelTag(' urgency="high"', `see delivery_id="${ID}"`)),
    );
    expect(scanClaudeTranscriptForChannelPush(input, query).confirmed).toBe(
      false,
    );
  });

  it('does not confirm when the delivery attribute has no closing token boundary', () => {
    const input = bytes(channelEntry(channelTag(` delivery_id="${ID}"junk`)));
    expect(scanClaudeTranscriptForChannelPush(input, query).confirmed).toBe(
      false,
    );
  });

  it('confirms a delivery attribute followed by whitespace and the closing bracket', () => {
    const input = bytes(channelEntry(channelTag(` delivery_id="${ID}" \t`)));
    expect(scanClaudeTranscriptForChannelPush(input, query).confirmed).toBe(
      true,
    );
  });

  it('does not confirm queue operations, even if they contain a channel tag', () => {
    const input = bytes(
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        sessionId: SESSION,
      }),
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        sessionId: SESSION,
        content: channelTag(` delivery_id="${ID}"`),
      }),
    );
    expect(scanClaudeTranscriptForChannelPush(input, query).confirmed).toBe(
      false,
    );
  });

  it.each([
    ['typed prompt', { origin: undefined, isMeta: undefined }],
    ['different server', { origin: { kind: 'channel', server: 'other' } }],
    ['different origin kind', { origin: { kind: 'system', server: SERVER } }],
    ['different session', { sessionId: 'other' }],
    ['missing session', { sessionId: undefined }],
    ['non-meta entry', { isMeta: false }],
    [
      'non-user message role',
      {
        message: {
          role: 'assistant',
          content: channelTag(` delivery_id="${ID}"`),
        },
      },
    ],
    [
      'structured content',
      {
        message: {
          content: [{ type: 'text', text: channelTag(` delivery_id="${ID}"`) }],
        },
      },
    ],
  ] as const)(
    'does not confirm a matching tag from a %s',
    (_source, fields) => {
      const input = bytes(
        channelEntry(channelTag(` delivery_id="${ID}"`), fields),
      );
      expect(scanClaudeTranscriptForChannelPush(input, query).confirmed).toBe(
        false,
      );
    },
  );

  it('does not confirm a channel entry whose content does not start with a channel tag', () => {
    const input = bytes(channelEntry(`please run delivery_id="${ID}"`));
    expect(scanClaudeTranscriptForChannelPush(input, query).confirmed).toBe(
      false,
    );
  });

  it('treats malformed JSON containing the delivery id as unconfirmed', () => {
    const input = bytes(`{"message":${ID}`);
    expect(scanClaudeTranscriptForChannelPush(input, query)).toEqual({
      confirmed: false,
      consumedBytes: input.length,
    });
  });

  it('leaves a trailing partial line unconsumed so it can be re-read once complete', () => {
    const complete = channelEntry(channelTag(` delivery_id="${ID}"`));
    const head = Buffer.from(
      `${JSON.stringify({ type: 'user' })}\n${complete.slice(0, 40)}`,
      'utf8',
    );
    const first = scanClaudeTranscriptForChannelPush(head, query);
    expect(first.confirmed).toBe(false);
    expect(first.consumedBytes).toBe(
      Buffer.byteLength(`${JSON.stringify({ type: 'user' })}\n`),
    );
    const rest = Buffer.from(`${complete}\n`, 'utf8');
    expect(scanClaudeTranscriptForChannelPush(rest, query).confirmed).toBe(
      true,
    );
  });

  it('never matches a malformed query id', () => {
    const input = bytes(channelEntry(channelTag(' delivery_id="x"')));
    expect(
      scanClaudeTranscriptForChannelPush(input, {
        ...query,
        deliveryId: 'x',
      }).confirmed,
    ).toBe(false);
  });

  it('handles a slice that is a view into a larger buffer', () => {
    const line = `${channelEntry(channelTag(` delivery_id="${ID}"`))}\n`;
    const backing = Buffer.from(`garbage-prefix${line}`, 'utf8');
    const view = backing.subarray(Buffer.byteLength('garbage-prefix'));
    expect(scanClaudeTranscriptForChannelPush(view, query).confirmed).toBe(
      true,
    );
  });
});

describe('isChannelDeliveryId', () => {
  it('accepts lowercase hex of 16–64 characters only', () => {
    expect(isChannelDeliveryId(ID)).toBe(true);
    expect(isChannelDeliveryId('ABCDEF0123456789')).toBe(false);
    expect(isChannelDeliveryId('abc')).toBe(false);
    expect(isChannelDeliveryId(`${ID}" x="`)).toBe(false);
  });
});

describe('isClaudeTranscriptPathForSession', () => {
  it('accepts an absolute <hostSessionId>.jsonl path', () => {
    expect(
      isClaudeTranscriptPathForSession(
        `/home/u/.claude/projects/-w/${SESSION}.jsonl`,
        SESSION,
      ),
    ).toBe(true);
  });

  it('rejects relative paths, other sessions and other extensions', () => {
    expect(isClaudeTranscriptPathForSession(`${SESSION}.jsonl`, SESSION)).toBe(
      false,
    );
    expect(isClaudeTranscriptPathForSession('/x/other.jsonl', SESSION)).toBe(
      false,
    );
    expect(
      isClaudeTranscriptPathForSession(`/x/${SESSION}.json`, SESSION),
    ).toBe(false);
    expect(isClaudeTranscriptPathForSession('/x/.jsonl', '')).toBe(false);
  });
});
