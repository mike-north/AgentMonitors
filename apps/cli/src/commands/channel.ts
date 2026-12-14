import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Command } from 'commander';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { DeliveryClaim } from '@agentmonitors/core';
import {
  CHANNEL_DELIVERY_ID_META_KEY,
  claudeCodeAdapter,
} from '@agentmonitors/core';
import {
  acknowledgeEventsClient,
  commitDeliveryClient,
  openSessionClient,
  preparePostDeliveryClient,
  previewSelectedDeliveryClient,
} from '../runtime-client.js';
import {
  callDaemon,
  DaemonUnsupportedRequestError,
  resolveSocketPath,
} from '../daemon-ipc.js';
import { readLocalState } from '../local-state.js';
import { workspacePaths } from '../workspace-paths.js';
import {
  deliveryOutageMessage,
  hookDeliveryOutage,
  isDeliveryConnectionFailure,
} from '../delivery-outage.js';
import {
  bootWorkspaceDaemon,
  hasWorkspaceEndpointOverride,
  workspaceSessionEnded,
} from '../workspace-daemon-boot.js';
import {
  readWorkspaceSession,
  recordWorkspaceSession,
  type WorkspaceSession,
} from '../workspace-daemon-record.js';
import {
  MAX_CHANNEL_CONTENT,
  packChannelEventsUnderCap,
  renderChannelEventWithCoverage,
  renderChannelReminderFooter,
  resolveChannelClaimFit,
} from '../channel-render.js';
import {
  reserveSizedDelivery,
  socketDeliveryReservationSource,
  type SizedDelivery,
} from '../reserve-sized-delivery.js';
import {
  ACK_TOOL,
  buildAckResultText,
  LEASED_ROW_EXCEPTION,
  parseAckArgs,
} from '../channel-ack.js';
import { getCliVersion } from '../cli-version.js';
import {
  MAX_TIMER_DELAY_MS,
  parseIntegerOption,
  type IntegerOptionRange,
} from '../integer-option.js';
import { reportError } from '../output.js';
import {
  CHANNEL_HEARTBEAT_REFRESH_MS,
  removeTransportHeartbeat,
  writeTransportHeartbeat,
} from '../transport-heartbeat.js';
import {
  createTranscriptConfirmer,
  type ChannelPushConfirmer,
} from '../channel-push-confirmation.js';
import { ChannelRoute } from '../channel-route.js';
import {
  DeliveryCommitUncertainError,
  runDeliveryCycle,
  type DeliveryCapabilities,
  type DeliveryOutcome,
  type DeliveryReservationClient,
} from '../delivery-core.js';

/** The configured MCP server name identifies this channel in host evidence. */
const CHANNEL_SERVER_NAME = 'agentmonitors';

/** Poll interval used when `--poll-ms` is omitted. */
const DEFAULT_POLL_MS = 3000;

/**
 * Accepted `--poll-ms` range. The floor bounds how hard a mistyped value can
 * drive the daemon: every poll is a socket round trip plus a heartbeat file
 * write, so 100 ms caps the loop at ten iterations a second. The ceiling is the
 * largest delay Node's timers honor; beyond it `setTimeout` fires after 1 ms.
 * @internal
 */
export const CHANNEL_POLL_MS_RANGE: IntegerOptionRange = {
  min: 100,
  max: MAX_TIMER_DELAY_MS,
};

interface ChannelServeOptions {
  socket?: string;
  pollMs: string;
  hostServerName: string;
  hostSessionId?: string;
  workspace?: string;
}

export const channelCommand = new Command('channel').description(
  'Claude Code channel integration',
);

channelCommand
  .command('serve')
  .description(
    'Run the AgentMon channel: push pending turn-interruptible deliveries into the Claude Code session as channel events',
  )
  .option(
    '--socket <path>',
    'Daemon Unix domain socket path (default: the same per-workspace socket `session start` binds to when the workspace is enabled — this takes precedence over $AGENTMONITORS_SOCKET for `channel serve` specifically, since it is spawned automatically and a stale env var must not cross workspaces; otherwise $AGENTMONITORS_SOCKET or the global default)',
  )
  .option(
    '--poll-ms <ms>',
    `Delivery poll interval in milliseconds, a whole number from ${String(CHANNEL_POLL_MS_RANGE.min)} to ${String(CHANNEL_POLL_MS_RANGE.max)}`,
    String(DEFAULT_POLL_MS),
  )
  .option(
    '--host-session-id <id>',
    'Host session id (default: $CLAUDE_CODE_SESSION_ID)',
  )
  .option(
    '--host-server-name <name>',
    'Host-assigned channel server identity',
    CHANNEL_SERVER_NAME,
  )
  .option('--workspace <path>', 'Workspace path (default: $CLAUDE_PROJECT_DIR)')
  .action(async (options: ChannelServeOptions) => {
    await runChannelServe(options);
  });

/**
 * Resolve the socket `channel serve` connects to.
 *
 * `channel serve` is spawned **automatically** by the plugin's `.mcp.json` —
 * with no flags at all — exactly like a hook. That means its socket
 * resolution needs the same isolation guarantee `hook deliver` documents and
 * enforces (`apps/cli/src/commands/hook.ts`, "Require an EXPLICIT
 * per-workspace socket..."): a stale `AGENTMONITORS_SOCKET` left over from a
 * different workspace must never win over an **enabled** workspace's own
 * persisted-or-derived socket, or `channel serve` silently binds to another
 * workspace's daemon (a session-isolation break) or a dead socket
 * (reproducing issue #358's symptom).
 *
 * This is deliberately a *different* precedence than
 * {@link resolveManualDaemonSocketPath} (issue #335), which is correct for
 * commands a user types by hand (`session close`/`list`, `events`, `doctor`,
 * `daemon status`) — there, an explicitly-set env var is a deliberate,
 * interactive override and should win. `channel serve` has no such
 * interactive moment, so for it alone:
 *
 * 1. An explicit `--socket` flag (always wins).
 * 2. The **enabled** workspace's persisted socket, or — if none has
 *    persisted yet — the derived per-workspace socket
 *    ({@link workspacePaths}), matching the exact formula `session start`
 *    lazy-boots with (`resolveSocketPath(state.socket ?? workspacePaths(workspace).socket)`).
 * 3. `AGENTMONITORS_SOCKET`, then the global default — both handled by
 *    {@link resolveSocketPath}'s own fallback chain when neither 1 nor 2
 *    apply (e.g. the workspace is not enabled).
 *
 * Do not change {@link resolveManualDaemonSocketPath} to match this — its
 * env-first order for the manual commands is deliberate (issue #335).
 */
export function resolveChannelSocketPath(
  socket: string | undefined,
  workspace: string | undefined,
): string {
  if (socket) {
    return resolveSocketPath(socket, { explicit: true });
  }

  const workspacePath =
    workspace ?? process.env['CLAUDE_PROJECT_DIR'] ?? process.cwd();
  const state = readLocalState(workspacePath);
  if (state.enabled) {
    return resolveSocketPath(
      state.socket ?? workspacePaths(workspacePath).socket,
    );
  }

  // Not enabled: no per-workspace socket to prefer, so fall back to the
  // existing AGENTMONITORS_SOCKET / global-default chain.
  return resolveSocketPath(undefined);
}

/**
 * Mint the identifier one push carries in its `delivery_id` meta (006
 * §4.5.2). 128 random bits as lowercase hex: unique per push, and made only of
 * characters no tag escaping can alter, so the host's rendered copy matches
 * byte for byte.
 */
export function mintChannelDeliveryId(): string {
  return randomBytes(16).toString('hex');
}

const channelCapabilities = {
  contentLimit: { max: MAX_CHANNEL_CONTENT, unit: 'utf16-code-units' },
  acceptsDirectPosts: true,
  lifecycles: ['turn-interruptible'],
} as const satisfies DeliveryCapabilities;

const channelSizing = {
  cap: channelCapabilities.contentLimit.max,
  renderReminderFooter: renderChannelReminderFooter,
  pack: packChannelEventsUnderCap,
  fit: resolveChannelClaimFit,
};

/** Reserve only the work that fits the channel's rendered payload (006 §5.5). @internal */
export function reserveSizedChannelDelivery(
  boundSession: string,
  socketPath: string,
): Promise<SizedDelivery | null> {
  return reserveSizedDelivery(boundSession, socketPath, channelSizing);
}

interface ChannelCyclePayload {
  content: string;
  meta: Record<string, string>;
  claim: DeliveryClaim;
  moreDeferred: boolean;
}

function channelReservationClient(
  socketPath: string,
): DeliveryReservationClient {
  let legacyDaemon = false;
  return {
    ...socketDeliveryReservationSource(socketPath),
    async previewForSizing(selection) {
      if (legacyDaemon) return undefined;
      try {
        return await previewSelectedDeliveryClient(socketPath, {
          ...selection,
          touchSessionWhenIdle: true,
        });
      } catch (error) {
        if (!(error instanceof DaemonUnsupportedRequestError)) throw error;
        legacyDaemon = true;
        process.stderr.write(
          'agentmonitors channel: the daemon does not support selected delivery previews; using legacy delivery requests.\n',
        );
        return undefined;
      }
    },
    preparePosts: (id, postIds, truncatedEventId) =>
      preparePostDeliveryClient(id, socketPath, postIds, truncatedEventId),
    commit: (id) => commitDeliveryClient(id, socketPath),
  };
}

/** Run the channel cycle with a claim-level push callback (006 §4.5.2). @internal */
export function runChannelDeliveryCycle(
  boundSession: string,
  socketPath: string,
  push: (
    claim: DeliveryClaim,
    moreDeferred: boolean,
    deliveryId: string,
  ) => Promise<void>,
  confirmer?: ChannelPushConfirmer,
  recordConfirmation?: () => void,
): Promise<DeliveryOutcome> {
  return runChannelPayloadCycle(
    boundSession,
    socketPath,
    ({ claim, moreDeferred }, deliveryId) =>
      push(claim, moreDeferred, deliveryId),
    confirmer,
    recordConfirmation,
  );
}

async function runChannelPayloadCycle(
  boundSession: string,
  socketPath: string,
  push: (payload: ChannelCyclePayload, deliveryId: string) => Promise<void>,
  confirmer?: ChannelPushConfirmer,
  recordConfirmation?: () => void,
  client = channelReservationClient(socketPath),
): Promise<DeliveryOutcome> {
  const deliveryId = mintChannelDeliveryId();
  // Establish an evidence source before the driver can reserve work (006 §4.5.2).
  const pending = confirmer?.begin(deliveryId);
  if (!pending) return 'no-confirmation-source';

  try {
    return await runDeliveryCycle(
      boundSession,
      'turn-interruptible',
      client,
      {
        ...channelSizing,
        canTruncateSingleEvent: true,
        renderReminderFooter: (reminder, sessionId) =>
          renderChannelReminderFooter(reminder, sessionId, socketPath),
        render: (claim, moreDeferred, cap) => {
          const { content, meta, ...coverage } = renderChannelEventWithCoverage(
            claim,
            { cap, moreDeferred, socketPath },
          );
          return {
            payload: { content, meta, claim, moreDeferred },
            ...coverage,
          };
        },
      },
      {
        capabilities: channelCapabilities,
        async surface(payload) {
          const result = await pending
            .wait(() => push(payload, deliveryId))
            .catch(() => 'unconfirmed' as const);
          return result === 'push-failed' ? 'failed' : result;
        },
      },
      recordConfirmation,
    );
  } finally {
    pending.close();
  }
}

/**
 * The MCP `instructions` string advertised by the channel server. Exported so
 * the parity test in `channel-ack.test.ts` can prove this fourth surface never
 * drifts from {@link LEASED_ROW_EXCEPTION} the way the schema hint's stale
 * wording once did (PR #445 review, round 13).
 */
export const CHANNEL_SERVER_INSTRUCTIONS =
  'AgentMon delivers monitor events here as <channel source="agentmonitors" ...>. ' +
  'Read each one and act on the work it describes. The tag meta carries urgency, ' +
  'event_count, and (for a single event) monitor_id and event_id. When you have ' +
  'handled events, call the agentmon_ack tool with their event_id values (or no ' +
  `arguments to acknowledge all unread, ${LEASED_ROW_EXCEPTION}).`;

/**
 * Collaborators the channel server's inbound tool handlers depend on.
 */
export interface ChannelToolHandlerDeps {
  /** Resolves (opening if needed) the tracked session this channel is bound to. */
  resolveSession: () => Promise<string>;
  /** Daemon socket the `events.ack` round trip is sent to. */
  socketPath: string;
}

/**
 * Registers the channel server's inbound MCP request handlers: `tools/list`
 * advertising `agentmon_ack`, and `tools/call` routing it through `events.ack`.
 *
 * This is the single place the channel server binds request schemas, shared by
 * `runChannelServe` and the Zod-runtime guard test, so that test exercises the
 * schemas the server really registers rather than a copy of them.
 */
export function registerChannelToolHandlers(
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- low-level Server is intentional, see runChannelServe
  server: Server,
  deps: ChannelToolHandlerDeps,
): void {
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [ACK_TOOL],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== ACK_TOOL.name) {
      throw new Error(`unknown tool: ${request.params.name}`);
    }
    const parsed = parseAckArgs(request.params.arguments);
    if (!parsed.ok) {
      return {
        content: [{ type: 'text', text: `Invalid arguments: ${parsed.error}` }],
        isError: true,
      };
    }
    try {
      const boundSession = await deps.resolveSession();
      // events.ack only touches rows projected to this session, so passing the
      // bound session id is the "outbound gate" that re-authorizes the ids (006 §4.3).
      await acknowledgeEventsClient(
        boundSession,
        parsed.args.eventIds,
        deps.socketPath,
      );
      const text = buildAckResultText(parsed.args.eventIds);
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: 'text', text: `Acknowledge failed: ${message}` }],
        isError: true,
      };
    }
  });
}

/** Resolve an existing registration or make the initial channel attachment. @internal */
export async function attachChannelSession(
  workspace: string | undefined,
  socketPath: string,
  request: WorkspaceSession & { overridden: boolean },
  previouslyAttached: boolean,
): Promise<string> {
  const workspacePath = path.resolve(workspace ?? process.cwd());
  if (workspaceSessionEnded(workspacePath, request))
    throw new Error('Host session has ended.');
  const binding = readWorkspaceSession(workspacePath, request);
  const input = claudeCodeAdapter.createSessionInput({
    hostSessionId: request.hostSessionId,
    ...(workspace ? { workspacePath } : {}),
  });
  const session =
    previouslyAttached || binding
      ? (
          await callDaemon(
            'session.list',
            {
              includeEndpoint: true,
              session: {
                adapter: input.adapter,
                hostSessionId: input.hostSessionId,
              },
            },
            { socketPath, timeoutMs: 500 },
          )
        ).find(
          (row) =>
            row.adapter === input.adapter &&
            row.hostSessionId === input.hostSessionId &&
            (!workspace ||
              (row.workspacePath != null &&
                path.resolve(row.workspacePath) === workspacePath)),
        )
      : await openSessionClient(input, socketPath, { includeEndpoint: true });
  if (!session) throw new Error('Host session is missing from the daemon.');
  if (workspaceSessionEnded(workspacePath, request))
    throw new Error('Host session has ended.');
  recordWorkspaceSession(
    workspacePath,
    socketPath,
    request,
    binding?.openedAt ?? session.createdAt.getTime(),
    request.overridden,
    session,
  );
  return session.id;
}

/**
 * Run the channel as a two-way MCP server. Outbound: poll the daemon for settled
 * `turn-interruptible` deliveries and push each into the session as a `<channel>`
 * event. Each poll RESERVES the delivery, pushes it, and COMMITS the claim only
 * after the push succeeds — so a rejected or disconnected push never permanently
 * consumes the delivery; the leased rows are released back to the hook transport
 * (006 §4, issue #300). Reserving leases the rows, so cross-transport dedup (006
 * §4.5) still holds during the push. Inbound: expose an `agentmon_ack` tool that
 * routes through `events.ack` so the agent can acknowledge what it has handled
 * (006 §4.3).
 */
async function runChannelServe(options: ChannelServeOptions): Promise<void> {
  // Reject a bad interval before anything else runs. Socket resolution reads
  // local state, can warn on stderr about an overlong --socket path, and can
  // probe a legacy daemon socket, so it must come after this check; so must
  // the MCP handshake. Commander supplies the default as a string, so an
  // omitted flag parses as DEFAULT_POLL_MS here too.
  const parsedPollMs = parseIntegerOption(
    '--poll-ms',
    options.pollMs,
    CHANNEL_POLL_MS_RANGE,
  );
  if (!parsedPollMs.ok) {
    reportError(parsedPollMs.message, false);
    return;
  }
  const pollMs = parsedPollMs.value;

  const hostSessionId =
    options.hostSessionId ?? process.env['CLAUDE_CODE_SESSION_ID'];
  const workspace = options.workspace ?? process.env['CLAUDE_PROJECT_DIR'];
  const socketPath = resolveChannelSocketPath(options.socket, workspace);
  const workspacePath = workspace ?? process.cwd();
  const request = hostSessionId
    ? {
        host: 'claude' as const,
        hostSessionId,
        overridden: hasWorkspaceEndpointOverride(options.socket),
      }
    : undefined;
  let attached = false;

  // The low-level Server is the correct API for a channel: it exposes the custom
  // `notification()` and the `experimental['claude/channel']` capability that the
  // high-level McpServer (tools/resources) does not. This is the "advanced use
  // case" the deprecation notice points to, and what the reference channels use.
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- see comment above
  const mcp = new Server(
    // Report the real package version, never a literal: this string is what a
    // host (and anyone reading an MCP handshake log) uses to identify which
    // build is serving the session, and a frozen `0.0.0` makes every release
    // indistinguishable from every other.
    { name: CHANNEL_SERVER_NAME, version: getCliVersion() },
    {
      capabilities: { experimental: { 'claude/channel': {} }, tools: {} },
      instructions: CHANNEL_SERVER_INSTRUCTIONS,
    },
  );

  let sessionId: string | undefined;
  const resolveSession = async (): Promise<string> => {
    if (!request) throw new Error('No host session available.');
    sessionId = await attachChannelSession(
      workspace,
      socketPath,
      request,
      attached,
    );
    attached = true;
    return sessionId;
  };

  // Inbound: advertise the agentmon_ack tool and route it through events.ack.
  registerChannelToolHandlers(mcp, { resolveSession, socketPath });

  // The host can consume an outage advisory once it has initialized MCP.
  let initialized = false;
  mcp.oninitialized = () => {
    initialized = true;
  };
  await mcp.connect(new StdioServerTransport());

  // Without a host session id we cannot bind to a session. Stay connected (the
  // ack tool reports an error if called), but do not poll.
  if (!hostSessionId || !request) {
    process.stderr.write(
      'agentmonitors channel: no CLAUDE_CODE_SESSION_ID available; not binding to a session.\n',
    );
    return;
  }

  // Transport heartbeat (issue #425). `channel serve` is a long-lived process
  // that FREEZES its environment — HOME, CLAUDE_PROJECT_DIR, the resolved
  // socket, the CLI binary — at session start, and keeps looking connected long
  // after any of them stops matching reality. Refreshing this record every poll
  // is what lets `doctor` say "your channel is bound to workspace X / socket Y /
  // version Z" instead of the silence that hid the 2026-07-18 misbinding.
  //
  // `startedAt` is captured once here so the record distinguishes "running
  // since session start" from "respawned seconds ago" across refreshes.
  const startedAt = new Date();
  const heartbeatInput = {
    transport: 'channel' as const,
    workspacePath: workspace ?? process.cwd(),
    socketPath,
    ...(hostSessionId ? { hostSessionId } : {}),
  };
  // Track the last delivery across refreshes: each write is a whole record, so
  // omitting this would erase a previously-reported delivery on the next poll.
  let lastDeliveryAt: Date | undefined;
  // Track host confirmation independently of daemon availability.
  const route = new ChannelRoute();
  const confirmer = createTranscriptConfirmer(
    hostSessionId,
    options.hostServerName,
  );
  // Set the instant EOF/shutdown begins (before the heartbeat record is
  // removed) and checked by every heartbeat write below. Without this, a poll
  // already in flight when EOF arrives settles AFTER the EOF handler removes
  // the heartbeat file, and its unconditional post-poll `heartbeat()` (below)
  // recreates the very record the clean-shutdown path just deleted — a
  // shut-down server would then read as "still listening" for the rest of the
  // TTL (issue #425 review, round 3).
  let shuttingDown = false;
  const isConnected = (): boolean => !shuttingDown;
  const heartbeat = (): void => {
    if (shuttingDown) return;
    if (workspaceSessionEnded(workspacePath, request)) {
      removeTransportHeartbeat('channel', heartbeatInput);
      return;
    }
    writeTransportHeartbeat({
      ...heartbeatInput,
      startedAt,
      ...(sessionId ? { sessionId } : {}),
      ...(lastDeliveryAt ? { lastDeliveryAt } : {}),
      channelRoute: route.snapshot(),
    });
  };
  // Write immediately on startup, before the first poll: a channel server that
  // can never reach its daemon must still be visible as "running but misbound"
  // rather than absent — the absent case reads as "no channel at all", which
  // points at the wrong fix entirely.
  heartbeat();

  // Independent refresh timer, NOT gated on the poll settling (issue #425
  // review). Refreshing only from inside `poll` ties this transport's
  // liveness signal to the daemon IPC's latency: a daemon wedged for longer
  // than `CHANNEL_HEARTBEAT_TTL_MS` would let a live, correctly-bound server
  // lapse to `heartbeat-stale` — blaming the TRANSPORT for the DAEMON's
  // outage, exactly the mis-attribution `poll`'s own post-settle refresh
  // (below) already avoids for the reserve/commit/release IPC itself. A third
  // of the TTL comfortably re-arms the lease well before it could expire, and
  // is independent of how long any single poll's round trip takes.
  const heartbeatTimer = setInterval(heartbeat, CHANNEL_HEARTBEAT_REFRESH_MS);
  heartbeatTimer.unref();

  const recordOutcome = (outcome: DeliveryOutcome): void => {
    switch (outcome) {
      case 'idle':
        return;
      case 'no-confirmation-source':
        route.noEvidenceSource();
        return;
      case 'push-failed':
        route.unconfirmed('push-failed');
        return;
      case 'unconfirmed':
        route.unconfirmed('unconfirmed-push');
        process.stderr.write(
          'agentmonitors channel: the host did not confirm a push; this channel process will stop pushing. An installed hook route can still deliver pending monitor work.\n',
        );
        return;
      case 'surfaced':
        return;
      case 'surfaced-uncommitted':
        // A lapsed reservation leaves monitor work eligible for redelivery.
        process.stderr.write(
          'agentmonitors channel: push confirmed but commit did not land; monitor claims may be retried.\n',
        );
        return;
    }
  };

  let reservations = channelReservationClient(socketPath);
  const poll = async (): Promise<void> => {
    if (workspaceSessionEnded(workspacePath, request)) return;
    const outage = hookDeliveryOutage(
      workspacePath,
      socketPath,
      request.host,
      request.hostSessionId,
    );
    try {
      const boundSession = await resolveSession();

      // An unconfirmed push stops further reservations by this process.
      // Installed hooks can still claim pending monitor work (006 §4.5.2).
      if (route.canPush) {
        const outcome = await runChannelPayloadCycle(
          boundSession,
          socketPath,
          ({ content, meta }, deliveryId) =>
            mcp.notification({
              method: 'notifications/claude/channel',
              params: {
                content,
                meta: { ...meta, [CHANNEL_DELIVERY_ID_META_KEY]: deliveryId },
              },
            }),
          confirmer,
          () => {
            lastDeliveryAt = new Date();
            route.confirmed(lastDeliveryAt);
          },
          reservations,
        );
        recordOutcome(outcome);
      }
      outage.clear();
    } catch (error) {
      if (error instanceof DeliveryCommitUncertainError) {
        process.stderr.write(
          'agentmonitors channel: push confirmed but the commit outcome is uncertain; monitor claims may be retried.\n',
        );
      }
      sessionId = undefined;
      reservations = channelReservationClient(socketPath);
      // Rebind after a failure. The replacement reads the durable workspace DB;
      // reservations that could not be released remain eligible after expiry.
      if (
        isDeliveryConnectionFailure(
          error instanceof DeliveryCommitUncertainError ? error.cause : error,
        ) &&
        isConnected() &&
        attached
      ) {
        const boot = await bootWorkspaceDaemon(
          workspacePath,
          socketPath,
          request,
          (message) => {
            process.stderr.write(`${message}\n`);
          },
          isConnected,
        );
        if (
          boot === 'unavailable' &&
          initialized &&
          isConnected() &&
          readLocalState(workspacePath).enabled &&
          route.snapshot().state === 'confirmed'
        ) {
          const deliveryId = mintChannelDeliveryId();
          const evidence = confirmer.begin(deliveryId);
          if (evidence) {
            try {
              await outage.report(async () => {
                const result = await evidence.wait(() =>
                  mcp.notification({
                    method: 'notifications/claude/channel',
                    params: {
                      content: deliveryOutageMessage(
                        workspacePath,
                        socketPath,
                        request,
                      ),
                      meta: { [CHANNEL_DELIVERY_ID_META_KEY]: deliveryId },
                    },
                  }),
                );
                if (result === 'confirmed') return true;
                route.unconfirmed(
                  result === 'push-failed' ? 'push-failed' : 'unconfirmed-push',
                );
                return false;
              });
            } finally {
              evidence.close();
            }
          } else route.noEvidenceSource();
        }
      }
    }
    // Refresh AFTER the poll settles, on the success and failure paths alike: a
    // server that cannot reach its daemon is still alive and still bound, and
    // reporting it as stale would blame the transport for the daemon's outage —
    // two different problems with two different fixes.
    heartbeat();
  };

  // Self-scheduling loop: the next poll is only armed after the current one
  // settles, so a slow daemon call can never overlap with the next poll.
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const loop = async (): Promise<void> => {
    await poll();
    if (!stopped) {
      timer = setTimeout(() => void loop(), pollMs);
      timer.unref();
    }
  };
  void loop();

  // MCP disconnect (stdin EOF): stop polling and close the transport, then let
  // the event loop drain naturally — no process.exit, so in-flight work and any
  // cleanup can complete first.
  process.stdin.on('end', () => {
    stopped = true;
    // Set BEFORE removing the record: an in-flight poll's `await` may still be
    // pending and its `finally`-style post-settle `heartbeat()` call happens
    // after this handler returns, so the guard must already be up before the
    // record is deleted, or that later call recreates it.
    shuttingDown = true;
    if (timer) {
      clearTimeout(timer);
    }
    clearInterval(heartbeatTimer);
    // Remove the heartbeat on a clean shutdown so `doctor` reports "no channel"
    // immediately rather than "stale channel" for the whole TTL — the two point
    // at different fixes. An unclean death (SIGKILL, host crash) leaves the
    // record behind, which is exactly what the TTL is for.
    removeTransportHeartbeat('channel', heartbeatInput);
    void mcp.close();
  });
}
