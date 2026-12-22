import os from 'node:os';
import { scanMonitors } from '@agentmonitors/core';
import { readLocalState } from './local-state.js';
import {
  shellSingleQuote,
  workspaceMonitorsDir,
} from './suggested-commands.js';
import {
  channelWriterIsGone,
  isHeartbeatStale,
  workspacePathsMatch,
  type TransportHeartbeat,
} from './transport-heartbeat.js';

/** A `doctor` check: the failing form, or the `idle` warning form. @internal */
export interface ChannelWorkspaceCheck {
  name: 'channel-workspace';
  status: 'fail' | 'warn';
  detail: string;
  remediation: string;
}

/** What `doctor` already knows about the channel servers and its own workspace. */
export interface ChannelWorkspaceInput {
  heartbeats: readonly TransportHeartbeat[];
  /** The workspace `doctor` is diagnosing. */
  workspacePath: string;
  /** Whether the report found definitions for it (honors `--dir`). */
  workspaceHasMonitors: boolean;
  /** Host session ids of the active Claude lead sessions in that workspace. */
  leadHostSessionIds: readonly string[];
  /** Those of them that currently declare an ephemeral monitor (007 §4). */
  ephemeralHostSessionIds: readonly string[];
  now: Date;
}

/** Whether a workspace holds any definition, parsed or not. */
async function hasMonitorDefinitions(workspacePath: string): Promise<boolean> {
  try {
    const scan = await scanMonitors(workspaceMonitorsDir(workspacePath));
    return scan.monitors.length > 0 || scan.errors.length > 0;
  } catch {
    // An unreadable directory does not prove that it is empty.
    return true;
  }
}

function describe(
  heartbeat: TransportHeartbeat,
  problems: readonly string[],
): string {
  const session = heartbeat.hostSessionId
    ? `, session ${heartbeat.hostSessionId}`
    : '';
  const home = workspacePathsMatch(heartbeat.workspacePath, os.homedir())
    ? ' (your home directory, so the session was probably launched from $HOME)'
    : '';
  return `A channel server (pid ${String(heartbeat.pid)}${session}) is bound to workspace "${heartbeat.workspacePath}"${home}, which ${problems.join(' and ')}.`;
}

function addMonitor(workspacePath: string): string {
  return `Add a monitor with \`cd ${shellSingleQuote(workspacePath)} && agentmonitors init <name>\`.`;
}

function remedy(workspacePath: string): string {
  return `If that session should receive your monitors, quit it and relaunch it from the workspace that holds them (\`cd <that workspace> && claude\`). If "${workspacePath}" is the intended workspace, run \`cd ${shellSingleQuote(workspacePath)} && agentmonitors init --enable-only\` to enable monitoring, and add a monitor with \`agentmonitors init <name>\` there.`;
}

/**
 * Flag live channel servers bound to a workspace that cannot feed them: no
 * enabled project, or no monitor definitions (005 §15, issue #824). Such a
 * channel is connected and correctly bound, so transport health reads it as
 * fine.
 *
 * It fails when the channel is bound here and monitoring is not enabled, or
 * when one of this workspace's active lead sessions has its channel bound
 * elsewhere. An enabled workspace with no monitors yet, and another project's
 * channel, only warn. Returns nothing for healthy channels.
 *
 * @internal
 */
export async function checkChannelWorkspaces(
  input: ChannelWorkspaceInput,
): Promise<ChannelWorkspaceCheck[]> {
  const failing: { text: string; remediation: string }[] = [];
  const unmonitored: typeof failing = [];
  const elsewhere: typeof failing = [];
  for (const heartbeat of input.heartbeats) {
    // Neither record names a running server.
    if (
      heartbeat.transport !== 'channel' ||
      isHeartbeatStale(heartbeat, input.now) ||
      channelWriterIsGone(heartbeat.pid)
    ) {
      continue;
    }
    const here = workspacePathsMatch(
      heartbeat.workspacePath,
      input.workspacePath,
    );
    const session = heartbeat.hostSessionId;
    // Ephemeral monitors need no definition file.
    const hasEphemeral =
      here &&
      session !== undefined &&
      input.ephemeralHostSessionIds.includes(session);
    const enabled = readLocalState(heartbeat.workspacePath).enabled;
    const problems = [
      ...(enabled ? [] : ['has no enabled project']),
      ...(hasEphemeral ||
      (here
        ? input.workspaceHasMonitors
        : await hasMonitorDefinitions(heartbeat.workspacePath))
        ? []
        : ['has no monitors']),
    ];
    if (problems.length === 0) continue;
    const text = describe(heartbeat, problems);
    if (here && enabled) {
      unmonitored.push({
        text,
        remediation: addMonitor(heartbeat.workspacePath),
      });
      continue;
    }
    const attributable =
      here ||
      (session !== undefined && input.leadHostSessionIds.includes(session));
    (attributable ? failing : elsewhere).push({
      text,
      remediation: remedy(heartbeat.workspacePath),
    });
  }

  const flagged = [...failing, ...unmonitored, ...elsewhere];
  if (flagged.length === 0) return [];
  const sentences = (
    entries: typeof failing,
    prefix: string,
    suffix: string,
  ): string[] =>
    entries.length === 0
      ? []
      : [`${prefix}${entries.map((entry) => entry.text).join(' ')} ${suffix}`];
  return [
    {
      name: 'channel-workspace',
      status: failing.length > 0 ? 'fail' : 'warn',
      detail: [
        ...sentences(
          failing,
          '',
          'It can look connected, but no monitor event will reach it.',
        ),
        ...sentences(
          unmonitored,
          'Warning: ',
          'The binding is correct, but nothing will arrive until a monitor is added.',
        ),
        ...sentences(
          elsewhere,
          'Warning: ',
          "It is not one of this workspace's sessions, so this does not fail the report, but it will not receive your monitors.",
        ),
      ].join(' '),
      remediation: [...new Set(flagged.map((entry) => entry.remediation))].join(
        ' ',
      ),
    },
  ];
}
