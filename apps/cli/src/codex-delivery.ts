/** Verify Codex session ownership and surface runtime reservations on its control socket. */
import { homedir } from 'node:os';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import type {
  AgentMonitorRuntime,
  AgentSessionRecord,
  DeliveryClaim,
  DeliveryLifecycle,
} from '@agentmonitors/core';
import { POST_MONITOR_ID } from '@agentmonitors/core';
import { z } from 'zod';

import { CodexControl, CodexRequestRejectedError } from './codex-control.js';
import {
  hostModeForRoute,
  readHostObservation,
  type ICodexHostMode,
} from './codex-host-mode.js';
import { readCodexSessionEndMarker } from './codex-session-end-marker.js';
import { buildEventBlock, escapeShellPath } from './delivery-event-render.js';
import { writeTransportHeartbeat } from './transport-heartbeat.js';

/** @internal Resolve the default control address without reading Codex configuration. */
export function codexControlSocketPath(): string {
  return join(
    process.env['CODEX_HOME'] ?? join(homedir(), '.codex'),
    'app-server-control',
    'app-server-control.sock',
  );
}

/** Lease policy depends on host enforcement at acceptance, not a client-side idle observation. */
interface ICodexDeliveryOptions {
  readonly workspacePath: string;
  readonly controlSocketPath: string;
  readonly daemonSocketPath: string;
  /** Only a peer whose idle-injection race safety has been established may supply this. */
  readonly idleInjection?: 'host-enforced';
  readonly timeoutMs?: number;
}

const loadedThreads = z.object({
  data: z.array(z.string().min(1)),
  nextCursor: z.string().min(1).nullish(),
});
const threadRead = z.object({
  thread: z.object({
    id: z.string().min(1),
    cwd: z.string().min(1),
    status: z.object({
      type: z.enum(['idle', 'active', 'notLoaded', 'systemError']),
    }),
    turns: z.array(
      z.object({
        id: z.string().min(1),
        status: z.enum(['inProgress', 'completed', 'interrupted', 'failed']),
      }),
    ),
  }),
});
const steerResult = z.object({ turnId: z.string().min(1) });
const injectResult = z.strictObject({});
const MAX_PAYLOAD_BYTES = 64 * 1024;

/** Loaded is an ownership check. Only explicit idle or one current turn authorizes a push. */
type TurnState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'active'; readonly turnId: string }
  | { readonly kind: 'unknown' };

/** @internal Doctor exposes verified attachment and current push availability independently. */
export interface CodexSessionDeliveryStatus {
  readonly hostSessionId: string;
  readonly attachment: 'shared daemon' | 'unknown';
  readonly delivery: 'push available' | 'push unavailable';
  /** The last verified turn state limits what the push route can currently accept. */
  readonly turnState?: 'active' | 'idle';
  /** The observation time bounds how long the cached turn state can prove reach. */
  readonly verifiedAt?: string;
  readonly reason?: string;
  readonly hostMode?: ICodexHostMode;
}

/** Verification messages are local facts. Peer-supplied error text stays off diagnostic output. */
class BindingFailure extends Error {}

/** @internal Drive the runtime's durable delivery lifecycle without assigning work or urgency. */
export class CodexDelivery {
  /** The daemon lifetime bounds the identity of its push heartbeat. */
  private readonly startedAt = new Date();
  private connection: CodexControl | undefined;
  private polling: Promise<void> | undefined;
  private closed = false;
  /** Tracks workspace bindings invalidated together when this connection fails. */
  private readonly verified = new Set<string>();
  /** Turn state belongs to the verified connection and is discarded with it. */
  private readonly turnStates = new Map<string, 'active' | 'idle'>();
  private readonly verificationTimes = new Map<string, string>();
  private readonly knownShared = new Set<string>();
  private readonly failures = new Map<string, string>();
  /** A normal-only decision waits for idle; settled high can still make progress. */
  private readonly deferredNormal = new Set<string>();

  constructor(
    private readonly runtime: AgentMonitorRuntime,
    private readonly options: ICodexDeliveryOptions,
  ) {}

  /** Build a read-only snapshot. A persisted binding alone cannot prove current reach. */
  status(session: AgentSessionRecord): CodexSessionDeliveryStatus {
    const verified =
      this.verified.has(session.id) &&
      session.transportBinding?.controlSocketPath ===
        this.options.controlSocketPath &&
      session.transportBinding.threadId === session.hostSessionId;
    const observation = session.workspacePath
      ? readHostObservation(session.workspacePath, session.hostSessionId)
      : undefined;
    const endedAt = session.workspacePath
      ? readCodexSessionEndMarker(session.workspacePath, session.hostSessionId)
      : undefined;
    const hostMode = this.knownShared.has(session.id)
      ? { mode: 'shared-daemon' as const }
      : observation &&
          (endedAt === undefined || observation.startedAt > endedAt)
        ? hostModeForRoute(
            observation,
            verified
              ? undefined
              : (this.failures.get(session.id) ??
                  'Control binding has not been verified.'),
          )
        : { mode: 'unknown' as const };
    const turnState = this.turnStates.get(session.id);
    const verifiedAt = this.verificationTimes.get(session.id);
    const failure = this.failures.get(session.id);
    return {
      hostSessionId: session.hostSessionId,
      attachment: this.knownShared.has(session.id)
        ? 'shared daemon'
        : 'unknown',
      hostMode,
      delivery: verified ? 'push available' : 'push unavailable',
      ...(verified && turnState ? { turnState } : {}),
      ...(verified && verifiedAt ? { verifiedAt } : {}),
      ...(verified
        ? {}
        : {
            reason:
              (failure === 'socket unreachable'
                ? this.endpointFailure()
                : failure) ?? 'Control binding has not been verified.',
          }),
    };
  }

  /** Coalesce overlapping triggers and allow hook IPC to run while waiting for the host. */
  poll(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.polling ??= this.pollSessions().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  /** Stop new sends, release in-flight work, and wait before daemon resources close. */
  async close(): Promise<void> {
    this.closed = true;
    try {
      this.connection?.close();
    } finally {
      await this.polling;
    }
  }

  /** Scan only active Codex leads belonging to this workspace's daemon. */
  private async pollSessions(): Promise<void> {
    const sessions = this.runtime
      .listSessions()
      .filter(
        (session) =>
          session.adapter === 'codex' &&
          session.role === 'lead' &&
          session.status === 'active' &&
          session.workspacePath === this.options.workspacePath,
      );
    const active = new Set(sessions.map(({ id }) => id));
    for (const id of this.deferredNormal) {
      if (!active.has(id)) this.deferredNormal.delete(id);
    }
    for (const id of this.verified) {
      if (!active.has(id)) {
        this.verified.delete(id);
        this.turnStates.delete(id);
        this.verificationTimes.delete(id);
      }
    }
    for (const id of this.knownShared) {
      if (!active.has(id)) this.knownShared.delete(id);
    }
    for (const id of this.failures.keys()) {
      if (!active.has(id)) this.failures.delete(id);
    }
    for (const session of sessions) {
      if (this.isClosed()) break;
      try {
        const connection = await this.connect();
        // Read ownership and current state on the same connection that will send.
        const state = await this.verify(connection, session);
        if (this.isClosed() || state.kind === 'unknown') continue;
        if (state.kind === 'active') {
          if (
            this.deferredNormal.has(session.id) &&
            this.runtime.previewSettledHighDelivery(session.id).length === 0
          )
            continue;
          await this.push(connection, session, state, 'turn-interruptible');
        } else {
          this.deferredNormal.delete(session.id);
          await this.push(connection, session, state, 'turn-interruptible');
          // An idle race check is needed only if the second reservation can send.
          const next =
            this.options.idleInjection === 'host-enforced'
              ? await this.verify(connection, session)
              : state;
          if (!this.isClosed() && next.kind === 'idle') {
            await this.push(connection, session, next, 'turn-idle');
          }
        }
      } catch (error) {
        let cause: unknown = error;
        if (error instanceof CodexRequestRejectedError && this.connection) {
          try {
            await this.verify(this.connection, session);
            continue;
          } catch (verificationError) {
            cause = verificationError;
          }
        }
        this.clearBinding(
          session.id,
          cause instanceof BindingFailure
            ? cause.message
            : cause instanceof CodexRequestRejectedError
              ? 'binding rejected: the Codex app-server rejected thread verification.'
              : this.endpointFailure(),
        );
      }
    }
  }

  /** Shutdown can retire the transport during any awaited app-server request. */
  private isClosed(): boolean {
    return this.closed;
  }

  /** Initialize a replacement connection before any persisted binding can be reused. */
  private async connect(): Promise<CodexControl> {
    if (this.connection) return this.connection;
    const connection = new CodexControl(
      this.options.controlSocketPath,
      () => {
        this.connection = undefined;
        for (const id of this.verified) {
          try {
            this.clearBinding(id, this.endpointFailure());
          } catch {
            // In-memory reach is already revoked. A later poll will reverify
            // persisted state even if SQLite could not clear it on disconnect.
          }
        }
      },
      this.options.timeoutMs,
    );
    this.connection = connection;
    try {
      await connection.initialize();
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  /** Distinguish a missing endpoint from an existing endpoint that cannot be reached. */
  private endpointFailure(): string {
    try {
      lstatSync(this.options.controlSocketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return 'no endpoint';
    }
    return 'socket unreachable';
  }

  /** Find an exact loaded ID, including on paginated hosts, without loading history as fallback. */
  private async requireLoaded(
    connection: CodexControl,
    threadId: string,
  ): Promise<void> {
    let cursor: string | undefined;
    const cursors = new Set<string>();
    for (let page = 0; page < 100; page++) {
      const listing = loadedThreads.parse(
        await connection.request(
          'thread/loaded/list',
          cursor ? { cursor } : {},
        ),
      );
      if (listing.data.includes(threadId)) return;
      cursor = listing.nextCursor ?? undefined;
      if (!cursor || cursors.has(cursor)) break;
      cursors.add(cursor);
    }
    throw new BindingFailure(
      'thread not loaded: the hook session ID was not listed on the shared control socket.',
    );
  }

  /** Couple hook identity to live thread metadata before recording an endpoint. */
  private async verify(
    connection: CodexControl,
    session: AgentSessionRecord,
  ): Promise<TurnState> {
    const { hostSessionId: threadId, id } = session;
    const { workspacePath, controlSocketPath } = this.options;
    await this.requireLoaded(connection, threadId);
    const { thread } = threadRead.parse(
      await connection.request('thread/read', { threadId, includeTurns: true }),
    );
    if (thread.id !== threadId || thread.status.type === 'notLoaded') {
      throw new BindingFailure(
        'thread not loaded: the loaded thread did not confirm the hook session ID.',
      );
    }
    if (thread.cwd !== workspacePath) {
      throw new BindingFailure(
        'The loaded thread workspace did not match the session workspace.',
      );
    }
    const inProgress = thread.turns.filter(
      ({ status }) => status === 'inProgress',
    );
    const turn = inProgress[0];
    let state: TurnState;
    if (thread.status.type === 'idle' && inProgress.length === 0) {
      state = { kind: 'idle' };
    } else if (
      thread.status.type === 'active' &&
      inProgress.length === 1 &&
      turn
    ) {
      state = { kind: 'active', turnId: turn.id };
    } else {
      throw new BindingFailure(
        'The loaded thread did not confirm its current turn state.',
      );
    }
    if (
      this.closed ||
      this.connection !== connection ||
      !this.runtime.setSessionTransportBinding(id, workspacePath, {
        threadId,
        controlSocketPath,
      })
    ) {
      return { kind: 'unknown' };
    }
    this.verified.add(id);
    this.turnStates.set(id, state.kind);
    this.verificationTimes.set(id, new Date().toISOString());
    this.knownShared.add(id);
    this.failures.delete(id);
    this.heartbeat(session);
    return state;
  }

  /** Record a verified push binding without treating a refresh as a delivery. */
  private heartbeat(session: AgentSessionRecord, delivered = false): void {
    writeTransportHeartbeat({
      transport: 'codex',
      workspacePath: this.options.workspacePath,
      socketPath: this.options.daemonSocketPath,
      hostSessionId: session.hostSessionId,
      sessionId: session.id,
      startedAt: this.startedAt,
      ...(delivered ? { lastDeliveryAt: new Date() } : {}),
    });
  }

  /** Failure returns ownership to hooks without opening a session or extending its lifetime. */
  private clearBinding(id: string, reason: string): void {
    this.verified.delete(id);
    this.turnStates.delete(id);
    this.verificationTimes.delete(id);
    this.failures.set(id, reason);
    this.runtime.setSessionTransportBinding(
      id,
      this.options.workspacePath,
      null,
    );
  }

  /** Surface the whole claim or release it. A reply is valid only for its live reservation. */
  private async push(
    connection: CodexControl,
    session: AgentSessionRecord,
    state: Exclude<TurnState, { kind: 'unknown' }>,
    lifecycle: DeliveryLifecycle,
  ): Promise<void> {
    const reservation = this.runtime.reserveDelivery(
      session.id,
      lifecycle,
      undefined,
      { passive: true },
    );
    if (!reservation) return;
    const { claim, reservationId, expiresAt } = reservation;
    try {
      // Leave the whole batch eligible for hooks. Preparing a direct post
      // consumes its offer, and a rejected push cannot restore that offer.
      if (claim.events.some(({ monitorId }) => monitorId === POST_MONITOR_ID)) {
        return;
      }
      if (state.kind === 'active' && claim.urgency !== 'high') {
        this.deferredNormal.add(session.id);
        return;
      }
      // The pinned host gives turn/start no idle precondition and provides no
      // verified idle-injection race guarantee. Wake consent cannot substitute
      // for either host guarantee, so only a host-enforced injection is eligible.
      if (
        state.kind === 'idle' &&
        this.options.idleInjection !== 'host-enforced'
      )
        return;
      const text = renderClaim(claim, this.options.daemonSocketPath);
      if (Buffer.byteLength(text) > MAX_PAYLOAD_BYTES) return;
      const threadId = session.hostSessionId;
      if (state.kind === 'active') {
        const result = steerResult.parse(
          await connection.request(
            'turn/steer',
            {
              threadId,
              expectedTurnId: state.turnId,
              input: [{ type: 'text', text }],
            },
            expiresAt,
          ),
        );
        if (result.turnId !== state.turnId)
          throw new CodexRequestRejectedError(
            'Codex responded for a different turn',
          );
      } else {
        injectResult.parse(
          await connection.request(
            'thread/inject_items',
            {
              threadId,
              items: [
                {
                  type: 'message',
                  role: 'user',
                  content: [{ type: 'input_text', text }],
                },
              ],
            },
            expiresAt,
          ),
        );
      }
      if (!this.closed) {
        this.runtime.commitDelivery(reservationId);
        this.heartbeat(session, true);
      }
    } finally {
      // A committed lease is already gone. Errors and shutdown leave monitor rows pending.
      this.runtime.releaseDelivery(reservationId);
    }
  }
}

/** Reuse bounded event rendering and include the shared coalesced reminder explicitly. */
function renderClaim(claim: DeliveryClaim, socketPath: string): string {
  const clean = (value: string) =>
    // eslint-disable-next-line no-control-regex -- Preserve line breaks while dropping terminal controls.
    value.replace(/[<>[\]\u0000-\u0009\u000b-\u001f\u007f]/g, ' ');
  const content = claim.events.length
    ? [
        ...claim.events.map((event) => buildEventBlock(event, clean)),
        clean(claim.coalescedReminder ?? ''),
      ]
        .filter(Boolean)
        .join('\n\n')
    : clean(claim.message);
  const scope = `--session ${escapeShellPath(claim.sessionId)} --socket ${escapeShellPath(socketPath)}`;
  const concreteIds = claim.events.map(({ eventId }) => eventId);
  const acknowledge = concreteIds.length
    ? `After handling the events shown, acknowledge them with \`agentmonitors events ack ${scope} --event-ids ${escapeShellPath(concreteIds.join(','))}\`.`
    : '';
  const inspect =
    concreteIds.length === 0 || claim.coalescedReminder
      ? `Inspect unread work with \`agentmonitors events list ${scope} --unread\`, then select the event IDs you handled and pass them to \`events ack\` with \`--event-ids\` using the same session and socket.`
      : '';
  return `AgentMon\n\n${content}\n\n${[acknowledge, inspect].filter(Boolean).join('\n')}`;
}
