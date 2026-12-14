/** Synthetic channel-origin transcript entries in Claude Code 2.1.335's format. */

/**
 * A complete JSONL entry written by the host after it accepts a channel push.
 * @internal
 */
export function channelTranscriptLine(
  sessionId: string,
  deliveryId: string,
  serverName = 'agentmonitors',
): string {
  return (
    JSON.stringify({
      parentUuid: 'parent',
      isSidechain: false,
      promptId: 'prompt',
      type: 'user',
      message: {
        role: 'user',
        content: `<channel source="${serverName}" event_count="1" delivery_id="${deliveryId}">\n1. update\n</channel>`,
      },
      isMeta: true,
      uuid: 'message',
      timestamp: '2026-12-03T16:13:11.096Z',
      permissionMode: 'auto',
      origin: { kind: 'channel', server: serverName },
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
      sessionId,
      version: '2.1.335',
      gitBranch: 'HEAD',
      dataFlowOn: true,
    }) + '\n'
  );
}
