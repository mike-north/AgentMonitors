import { randomBytes } from 'node:crypto';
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
  POST_MONITOR_ID,
  claudeCodeAdapter,
} from '@agentmonitors/core';
import {
  acknowledgeEventsClient,
  commitDeliveryClient,
  openSessionClient,
  preparePostDeliveryClient,
  releaseDeliveryClient,
} from '../runtime-client.js';
import { resolveSocketPath } from '../daemon-ipc.js';
import { readLocalState } from '../local-state.js';
import { workspacePaths } from '../workspace-paths.js';
import {
  MAX_CHANNEL_CONTENT,
  packChannelEventsUnderCap,
  renderChannelEvent,
  renderChannelEventWithCoverage,
  renderChannelReminderFooter,
  resolveChannelClaimFit,
} from '../channel-render.js';
import {
  reserveSizedDelivery,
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
  CHANNEL_HEARTBEAT_TTL_MS,
  removeTransportHeartbeat,
  writeTransportHeartbeat,
} from '../transport-heartbeat.js';
import {
  createTranscriptConfirmer,
  type ChannelPushConfirmer,
} from '../channel-push-confirmation.js';
import { ChannelRoute } from '../channel-route.js';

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

/** The outcome of one {@link runChannelDeliveryCycle}. */
export type ChannelDeliveryOutcome =
  /** Nothing pending to surface this poll. */
  | 'idle'
  /**
   * No usable host evidence source for this session (006 §4.5.2), so nothing
   * was reserved or pushed. Pending monitor work remains eligible for hooks.
   */
  | 'no-confirmation-source'
  /** The host confirmed the push and the claim was committed (deduped from the hook path). */
  | 'surfaced'
  /** A claim was reserved but the push rejected; the reservation was released. */
  | 'push-failed'
  /**
   * The push was attempted, but the host never confirmed it within the bound
   * (006 §4.5.2) — typically a host that loaded the channel without a
   * listener and dropped the event (006 §12.6). The reservation was released,
   * so monitor work returns to pending and installed hooks can claim it. If the host
   * did surface it after all, the result is a duplicate, never a loss (PP1).
   */
  | 'unconfirmed'
  /**
   * The host confirmed the push, but the commit did not land: the reservation
   * was already gone (the daemon restarted and dropped its in-memory lease, or
   * the lease expired). The rows were never marked claimed, so they stay
   * eligible for re-delivery via the hook path or the next poll. This makes
   * channel delivery **at-least-once** in this rare window (a possible
   * duplicate surface) — never at-most-once (a lost delivery), which is the
   * safe direction. Distinct from `surfaced` so a caller never mistakes it for
   * a committed claim.
   */
  | 'surfaced-uncommitted';

/**
 * Mint the identifier one push carries in its `delivery_id` meta (006
 * §4.5.2). 128 random bits as lowercase hex: unique per push, and made only of
 * characters no tag escaping can alter, so the host's rendered copy matches
 * byte for byte.
 */
export function mintChannelDeliveryId(): string {
  return randomBytes(16).toString('hex');
}

/** Reserve only the work that fits the channel's rendered payload. */
export function reserveSizedChannelDelivery(
  boundSession: string,
  socketPath: string,
): Promise<SizedDelivery | null> {
  return reserveSizedDelivery(boundSession, socketPath, {
    cap: MAX_CHANNEL_CONTENT,
    renderReminderFooter: renderChannelReminderFooter,
    pack: packChannelEventsUnderCap,
    fit: resolveChannelClaimFit,
  });
}

/**
 * One reserve → push → confirm → commit/release delivery cycle for a bound
 * session (006 §4.5.1, §4.5.2; issues #300, #535).
 *
 * A resolved push is not evidence that anything surfaced: a host that loaded
 * the channel server without a channel listener drops the event and still
 * reports success (006 §12.6). The cycle therefore commits only on **host
 * confirmation**:
 *
 * 1. Mint a delivery id and start a confirmation with `confirmer` BEFORE
 *    reserving. If there is no confirmer, or it has no usable evidence source
 *    for this session, nothing is reserved or pushed
 *    (`'no-confirmation-source'`). Pending work remains eligible for hooks.
 * 2. Reserve the pending `turn-interruptible` delivery, which leases the rows
 *    so the hook transport will not double-surface them (006 §4.5).
 * 3. Prepare any rendered direct-post offers before pushing the claim with
 *    its delivery id. Preparation consumes those offers durably (006 §4.5.1).
 *    Attempt the push even if the confirmation source has since been lost.
 *    A rejected push RELEASES the monitor reservation (`'push-failed'`).
 * 4. Bound the send and host confirmation by one deadline. Confirmed → COMMIT (the rows
 *    become claimed, deduped from the hook path). Not confirmed within the
 *    bound → RELEASE (`'unconfirmed'`): monitor work returns to pending for
 *    the hook path. Prepared posts stay consumed, with unread history and any
 *    remaining scheduled offers available. A late confirmation can duplicate
 *    monitor delivery (PP1).
 *
 * The rows are never acknowledged by this path (BP2); a committed claim only
 * means "the host accepted it into the session".
 *
 * **Bounded reservation (006 §5.5, issue #442).** {@link
 * reserveSizedChannelDelivery} sizes (and, if the preview↔reserve race leaves
 * an oversized or mismatched claim, re-sizes) the reservation so the claimed
 * set equals the rendered set; `push` receives `moreDeferred` so the renderer
 * can signpost that more is pending.
 *
 * Reserve/commit IPC errors propagate to the caller (the poll loop maps them
 * to "daemon unreachable → drop the cached session"); push rejection and
 * missing confirmation are handled here, not thrown. Release after a failed or
 * unconfirmed push is best-effort: if it also fails, the reservation
 * self-expires. `push` and `confirmer` are the seams the tests inject to drive
 * every path without a live Claude Code host.
 * `recordConfirmation` observes host acceptance independently of the commit reply.
 */
export async function runChannelDeliveryCycle(
  boundSession: string,
  socketPath: string,
  push: (
    claim: DeliveryClaim,
    moreDeferred: boolean,
    deliveryId: string,
  ) => Promise<void>,
  confirmer?: ChannelPushConfirmer,
  recordConfirmation?: () => void,
): Promise<ChannelDeliveryOutcome> {
  const deliveryId = mintChannelDeliveryId();
  const pending = confirmer?.begin(deliveryId);
  if (!pending) return 'no-confirmation-source';

  try {
    const sized = await reserveSizedChannelDelivery(boundSession, socketPath);
    if (!sized) return 'idle';
    const { reservation, moreDeferred } = sized;
    if (
      reservation.claim.events.some(
        (event) => event.monitorId === POST_MONITOR_ID,
      )
    ) {
      const rendered = renderChannelEventWithCoverage(reservation.claim, {
        moreDeferred,
        socketPath,
      });
      const postIds = reservation.claim.events
        .slice(0, rendered.presentedCount)
        .filter((event) => event.monitorId === POST_MONITOR_ID)
        .map((event) => event.eventId);
      const prepared = await preparePostDeliveryClient(
        reservation.reservationId,
        socketPath,
        postIds,
        rendered.truncatedEventId,
      ).catch(async (error: unknown) => {
        await releaseDeliveryClient(
          reservation.reservationId,
          socketPath,
        ).catch(() => undefined);
        throw error;
      });
      if (!prepared) {
        await releaseDeliveryClient(reservation.reservationId, socketPath);
        return 'idle';
      }
    }
    const release = (): Promise<unknown> =>
      releaseDeliveryClient(reservation.reservationId, socketPath).catch(
        () => undefined,
      );

    const result = await pending
      .wait(() => push(reservation.claim, moreDeferred, deliveryId))
      .catch(() => 'unconfirmed' as const);
    if (result !== 'confirmed') {
      await release();
      return result;
    }
    recordConfirmation?.();

    // commit returns null when the reservation was already gone (the daemon
    // restarted, or the lease expired): the host has the event, but the rows were
    // never claimed, so they stay eligible for re-delivery. Prepared post
    // offers stay consumed and retain their full text in unread history.
    const committed = await commitDeliveryClient(
      reservation.reservationId,
      socketPath,
    );
    return committed === null ? 'surfaced-uncommitted' : 'surfaced';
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
  // session.open is idempotent: it resumes the session a SessionStart hook already
  // opened for this (adapter, hostSessionId), or opens a new one. Shared by the
  // poll loop and the ack tool.
  const resolveSession = async (): Promise<string> => {
    if (!hostSessionId) {
      throw new Error('no host session id available');
    }
    sessionId ??= (
      await openSessionClient(
        claudeCodeAdapter.createSessionInput({
          hostSessionId,
          ...(workspace ? { workspacePath: workspace } : {}),
        }),
        socketPath,
      )
    ).id;
    return sessionId;
  };

  // Inbound: advertise the agentmon_ack tool and route it through events.ack.
  registerChannelToolHandlers(mcp, { resolveSession, socketPath });

  await mcp.connect(new StdioServerTransport());

  // Without a host session id we cannot bind to a session. Stay connected (the
  // ack tool reports an error if called), but do not poll.
  if (!hostSessionId) {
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
  // Whether this process's pushes are proven to reach the session (006
  // §4.5.2). Reported in every heartbeat so `doctor`/`verify` can say
  // confirmed / unproven from evidence rather than from "connected".
  const route = new ChannelRoute();
  // The Claude adapter's evidence source: the session transcript a hook
  // recorded for this host session.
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
  const heartbeat = (): void => {
    if (shuttingDown) {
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
  const heartbeatTimer = setInterval(
    heartbeat,
    Math.floor(CHANNEL_HEARTBEAT_TTL_MS / 3),
  );
  heartbeatTimer.unref();

  const recordOutcome = (outcome: ChannelDeliveryOutcome): void => {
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

  const poll = async (): Promise<void> => {
    try {
      const boundSession = await resolveSession();
      // An unconfirmed push stops further reservations by this process.
      // Installed hooks can still claim pending monitor work (006 §4.5.2).
      if (route.canPush) {
        const outcome = await runChannelDeliveryCycle(
          boundSession,
          socketPath,
          (claim, moreDeferred, deliveryId) => {
            const { content, meta } = renderChannelEvent(claim, {
              moreDeferred,
              socketPath,
            });
            return mcp.notification({
              method: 'notifications/claude/channel',
              params: {
                content,
                meta: { ...meta, [CHANNEL_DELIVERY_ID_META_KEY]: deliveryId },
              },
            });
          },
          confirmer,
          () => {
            lastDeliveryAt = new Date();
            route.confirmed(lastDeliveryAt);
          },
        );
        recordOutcome(outcome);
      }
    } catch {
      // Reserve/commit/release IPC failed → daemon unreachable / socket missing:
      // the hook-state transport still delivers durably (006 §7), and any
      // reservation we couldn't release self-expires. Drop the cached session id
      // and retry.
      sessionId = undefined;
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
