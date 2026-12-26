/**
 * Integration coverage for the SELF-SUFFICIENCY of delivered text (issues #438
 * and #434), driving a REAL runtime (real store, real session projection, real
 * `claimDelivery` decision) and then rendering the resulting `DeliveryClaim`
 * through BOTH real transports — the hook-deliver renderer and the channel
 * renderer. That combination is what these two issues are actually about: one
 * semantic message produced by the host-agnostic core, attributed differently
 * by each delivery surface, and self-sufficient enough that a recipient can
 * finish the loop without consulting anything outside the payload.
 *
 * Expected values below are written from the spec (002 §9.2/§9.3, 006 §5.1/§5.5),
 * NOT read back from the implementation.
 *
 * @see ../../../docs/specs/002-runtime-delivery.md §9.2 (normal reminder wording
 *   contract, fresh batches)
 * @see ../../../docs/specs/006-agent-integration.md §5 (delivery format:
 *   transport-owned attribution, per-batch ack instruction)
 * @see https://github.com/mike-north/AgentMonitors/issues/438
 * @see https://github.com/mike-north/AgentMonitors/issues/434
 */
import { confirmingHost } from './channel-push-confirmation.test-support.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AgentMonitorRuntime,
  RuntimeStore,
  SourceRegistry,
  claudeCodeAdapter,
  createDb,
} from '@agentmonitors/core';
import type { DeliveryClaim } from '@agentmonitors/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_CHANNEL_CONTENT,
  renderChannelEvent,
  renderChannelReminderFooter,
  resolveChannelClaimFit,
} from './channel-render.js';
import { runChannelDeliveryCycle } from './commands/channel.js';
import {
  reserveRenderAndCommitHookDelivery,
  writeAndCommitHookDelivery,
} from './commands/hook.js';
import { createDaemonServer } from './daemon-ipc.js';
import {
  MAX_ADDITIONAL_CONTEXT,
  renderHookDelivery,
  renderHookReminderFooter,
  resolveHookClaimFit,
} from './hook-deliver-render.js';

const tempRoots: string[] = [];

// Both real transports (`hook deliver`, `channel serve`) always have a
// resolved daemon socket path on hand and thread it into every rendered
// action step (issue #358, PR #445 review finding 4) — a copy-pasted
// recovery command must never fall back to a stale `$AGENTMONITORS_SOCKET`.
// Exercising the renderers with no `socketPath` (as this suite previously
// did) asserts a string neither production surface ever actually emits, so
// every render call below passes this stable path and every expectation
// includes its `--socket` clause.
const TEST_SOCKET_PATH = '/tmp/agentmon-delivery-text-test.sock';
const SOCKET_CLAUSE = ` --socket '${TEST_SOCKET_PATH}'`;

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The coalesced reminder body 002 §9.2/§9.3 requires the runtime to emit —
 * transcribed from the spec: semantic, transport- and verb-neutral (no
 * product-name attribution and no CLI verb, both transport-owned per PR #445
 * review finding 2), free of the legacy `inbox` model (002 §12).
 */
function expectedReminder(): string {
  return 'Monitored changes are pending.';
}

/**
 * The hook transport's own action step, appended after
 * {@link expectedReminder} (`hook-deliver-render.ts`'s
 * `buildHookReminderActionStep`): concrete, session-scoped CLI commands
 * including the acknowledge step.
 */
function expectedHookActionStep(sessionId: string): string {
  return (
    ` Run \`agentmonitors events list --session ${sessionId}${SOCKET_CLAUSE} --unread\` ` +
    `to see them, then acknowledge only the ones you handled, using their comma-separated ids from that list: ` +
    `\`agentmonitors events ack --session ${sessionId}${SOCKET_CLAUSE} --event-ids <ids>\`.`
  );
}

/**
 * The channel transport's own action step (`channel-render.ts`'s
 * `buildChannelReminderActionStep`): lists unread events FIRST — a
 * prerequisite, not an "or" alternative (PR #445 review, finding 2 round 2) —
 * then points at its `agentmon_ack` MCP tool, scoped to the handled ids,
 * rather than repeating the hook's CLI ack verb.
 */
function expectedChannelActionStep(sessionId: string): string {
  return (
    ' Run ' +
    `\`agentmonitors events list --session ${sessionId}${SOCKET_CLAUSE} --unread\` ` +
    'to see them, then call the agentmon_ack tool with the event_id values of the ones you handled.'
  );
}

interface Harness {
  runtime: AgentMonitorRuntime;
  store: RuntimeStore;
  sessionId: string;
  workspacePath: string;
  /** Materialize one durable event of `urgency` into the shared workspace. */
  emit: (
    urgency: 'low' | 'normal' | 'high',
    objectKey: string,
    createdAt?: Date,
    body?: string,
  ) => string;
}

function buildHarness(hostSessionId: string): Harness {
  const workspacePath = mkdtempSync(path.join(tmpdir(), 'agentmon-text-'));
  tempRoots.push(workspacePath);
  const db = createDb(':memory:');
  const store = new RuntimeStore(db);
  const runtime = new AgentMonitorRuntime(store, new SourceRegistry(), [
    claudeCodeAdapter,
  ]);
  const session = runtime.openSession(
    claudeCodeAdapter.createSessionInput({ hostSessionId, workspacePath }),
  );
  return {
    runtime,
    store,
    sessionId: session.id,
    workspacePath,
    emit: (
      urgency,
      objectKey,
      createdAt = new Date(),
      body = `Review the change in ${objectKey}.`,
    ) =>
      store.insertEvent({
        workspacePath,
        monitorId: 'docs-monitor',
        sourceName: 'manual',
        urgency,
        title: `Change in ${objectKey}`,
        body,
        summary: `Change in ${objectKey}`,
        payload: {},
        snapshotMetadata: {},
        snapshotText: null,
        diffText: null,
        objectKey,
        queryScope: { doc: objectKey },
        tags: ['docs'],
        createdAt,
      }).id,
  };
}

// The high-urgency settle window (006 §5.2/§9.1): an event must be at least
// this old before a `turn-interruptible` claim will surface it.
const SETTLED = new Date(Date.now() - 60_000);

describe('delivered text is self-sufficient and transport-attributed (issues #438, #434)', () => {
  // Issue #438, the core acceptance criterion: ONE coalesced reminder produced
  // by the host-agnostic runtime, rendered by BOTH transports, each applying its
  // own attribution. The hook prefixes its label (its `additionalContext`
  // arrives in the context window unlabeled, so the source must be named); the
  // channel adds nothing (its `<channel source="agentmonitors">` tag already
  // names the source, so a prefix would double-attribute).
  it('renders one coalesced reminder with transport-appropriate attribution on hook and channel', () => {
    const h = buildHarness('claude-438-parity');
    h.emit('normal', 'doc-1');

    const claim = h.runtime.claimDelivery(h.sessionId, 'turn-interruptible');
    expect(claim).not.toBeNull();
    if (!claim) throw new Error('expected a coalesced reminder claim');
    expect(claim.urgency).toBe('normal');
    expect(claim.events).toEqual([]); // §9.2: a reminder carries no event bodies

    // 1. The RUNTIME's message is semantic: no product name, no legacy `inbox`,
    //    and carries no transport-specific verb (PR #445 review, finding 2) —
    //    each transport supplies its own concrete action step below.
    expect(claim.message).toBe(expectedReminder());
    expect(claim.message).not.toContain('AgentMon');
    expect(claim.message).not.toContain('inbox');

    // 2. HOOK transport: owns attribution → prepends its label, and appends
    //    its OWN CLI action step after the semantic body.
    const hookOut = renderHookDelivery(claim, 'UserPromptSubmit', {
      socketPath: TEST_SOCKET_PATH,
    });
    const hookCtx = hookOut?.hookSpecificOutput.additionalContext ?? '';
    expect(hookCtx).toBe(
      `AgentMon: ${expectedReminder()}${expectedHookActionStep(h.sessionId)}`,
    );

    // 3. CHANNEL transport: adds NO attribution — the tag already names the
    //    source. It appends its OWN `agentmon_ack`-pointing action step, never
    //    the hook's CLI ack verb.
    const { content, meta } = renderChannelEvent(claim, {
      socketPath: TEST_SOCKET_PATH,
    });
    expect(content).toBe(
      `${expectedReminder()}${expectedChannelActionStep(h.sessionId)}`,
    );
    expect(content).not.toContain('AgentMon');
    expect(content).not.toContain('events ack');
    expect(meta['urgency']).toBe('normal');

    // 4. Both surfaces carry a self-sufficient recovery command (the
    //    transport-neutral part) — but only the hook names the CLI ack verb;
    //    the channel points at its own tool instead (PR #445 review, finding
    //    2), so a channel-connected agent never gets two conflicting
    //    acknowledge paths.
    for (const surface of [hookCtx, content]) {
      expect(surface).toContain(
        `agentmonitors events list --session ${h.sessionId}${SOCKET_CLAUSE} --unread`,
      );
      expect(surface).not.toContain('inbox');
    }
    expect(hookCtx).toContain(
      `agentmonitors events ack --session ${h.sessionId}${SOCKET_CLAUSE}`,
    );
    expect(content).not.toContain('events ack');
  });

  // Acknowledgment instructions remain necessary for handled work even though
  // a fresh reminder no longer depends on acknowledgment of the previous batch.
  it('delivers the ack instruction without withholding a later fresh batch', () => {
    const h = buildHarness('claude-434-coalesce');
    h.emit('normal', 'doc-1');

    // Deliver → the reminder surfaces AND claims the event (claimed ≠ acked).
    const first = h.runtime.claimDelivery(h.sessionId, 'turn-interruptible');
    expect(first).not.toBeNull();
    if (!first) throw new Error('expected a first reminder claim');
    const deliveredText =
      renderHookDelivery(first, 'UserPromptSubmit', {
        socketPath: TEST_SOCKET_PATH,
      })?.hookSpecificOutput.additionalContext ?? '';

    // (a) The ORIGINAL delivery text contained the completion instruction.
    expect(deliveredText).toContain(
      `agentmonitors events ack --session ${h.sessionId}${SOCKET_CLAUSE}`,
    );

    // (b) The recipient acts but does NOT ack. A newer event fires...
    h.emit('normal', 'doc-2');

    expect(
      h.runtime.claimDelivery(h.sessionId, 'turn-interruptible')?.message,
    ).toBe(expectedReminder());
    expect(h.store.unreadEventsForSession(h.sessionId)).toHaveLength(2);
    expect(
      h.runtime.claimDelivery(h.sessionId, 'turn-interruptible'),
    ).toBeNull();

    // Explicit acknowledgment clears the handled backlog; it is not needed to
    // allow a third event to surface.
    h.runtime.acknowledgeSession(h.sessionId);
    h.emit('normal', 'doc-3');
    const afterAck = h.runtime.claimDelivery(h.sessionId, 'turn-interruptible');
    expect(afterAck).not.toBeNull();
    expect(afterAck?.message).toBe(expectedReminder());
  });

  // Issue #434, the recap half of the DoD: a SessionStart (`post-compact`)
  // recap injects concrete event bodies and claims them, so it must carry the
  // ack instruction too — once for the whole batch, not per event.
  it('carries a single ack instruction in a post-compact recap batch', () => {
    const h = buildHarness('claude-434-recap');
    h.emit('normal', 'doc-1');
    h.emit('normal', 'doc-2');

    const recap = h.runtime.claimDelivery(h.sessionId, 'post-compact');
    expect(recap).not.toBeNull();
    if (!recap) throw new Error('expected a recap claim');
    expect(recap.mode).toBe('recap');
    expect(recap.events.length).toBeGreaterThan(0); // recap injects bodies

    const ctx =
      renderHookDelivery(recap, 'SessionStart', {
        socketPath: TEST_SOCKET_PATH,
      })?.hookSpecificOutput.additionalContext ?? '';
    expect(ctx).toContain(
      `When handled, acknowledge: agentmonitors events ack --session ${h.sessionId}${SOCKET_CLAUSE}`,
    );
    // Once per BATCH, not once per event (006 §5.1 injection-size concern).
    expect(ctx.split('When handled, acknowledge:').length - 1).toBe(1);
    // The recap still injects the real event bodies alongside it.
    expect(ctx).toContain('Review the change in doc-1.');
  });

  // PR #445 review, finding 1 (BLOCKER): `agentmonitors events ack --session
  // <id>` with no `--event-ids` acknowledges EVERY unread event for the
  // session. A CAPPED high-urgency delivery deferred the second event (it
  // genuinely stays pending and re-delivers per §5.5) — a compliant agent
  // that runs the delivered instruction verbatim must NOT silently acknowledge
  // (and thereby permanently drop from ordinary redelivery) the event it
  // never saw.
  it('scopes the ack instruction to only the rendered events of a capped high-urgency delivery, never the deferred remainder', () => {
    const h = buildHarness('claude-445-capped');
    h.emit('high', 'doc-1', SETTLED);
    h.emit('high', 'doc-2', SETTLED);

    // Cap the claim to exactly 1 event (mirrors the hook transport sizing a
    // length-bounded `additionalContext` — issue #299).
    const claim = h.runtime.claimDelivery(h.sessionId, 'turn-interruptible', 1);
    expect(claim).not.toBeNull();
    if (!claim) throw new Error('expected a capped high-urgency claim');
    expect(claim.events).toHaveLength(1);
    const [renderedEvent] = claim.events;
    if (!renderedEvent) throw new Error('expected one rendered event');

    const ctx =
      renderHookDelivery(claim, 'PreToolUse', {
        moreDeferred: true,
        socketPath: TEST_SOCKET_PATH,
      })?.hookSpecificOutput.additionalContext ?? '';

    // The instruction names ONLY the rendered event's id.
    expect(ctx).toContain(
      `agentmonitors events ack --session ${h.sessionId}${SOCKET_CLAUSE} --event-ids ${renderedEvent.eventId}`,
    );
    // It must never claim to ack a second id — only one event was rendered.
    expect(ctx).not.toContain(`${renderedEvent.eventId},`);

    // The instruction, run exactly as delivered, must leave the deferred
    // event unread — proving no silent loss.
    h.runtime.acknowledgeSession(h.sessionId, [renderedEvent.eventId]);
    const stillUnread = h.store.unreadEventsForSession(h.sessionId, 'high');
    expect(stillUnread).toHaveLength(1);
    expect(stillUnread[0]?.objectKey).toBe('doc-2');
  });

  // PR #445 review, finding 1: the SAME scoping applies to a `post-compact`
  // recap, whose rendered `events` (up to 10, §9.4) can be fewer than the
  // FULL unread set the recap decision actually claims at commit time.
  it('scopes a recap ack instruction to only the rendered events, leaving un-rendered claimed events recoverable', () => {
    const h = buildHarness('claude-445-recap-scope');
    h.emit('normal', 'doc-1');
    h.emit('normal', 'doc-2');

    const recap = h.runtime.claimDelivery(h.sessionId, 'post-compact');
    expect(recap).not.toBeNull();
    if (!recap) throw new Error('expected a recap claim');
    const ids = recap.events.map((event) => event.eventId).join(',');

    const ctx =
      renderHookDelivery(recap, 'SessionStart', {
        socketPath: TEST_SOCKET_PATH,
      })?.hookSpecificOutput.additionalContext ?? '';
    expect(ctx).toContain(
      `When handled, acknowledge: agentmonitors events ack --session ${h.sessionId}${SOCKET_CLAUSE} --event-ids ${ids}`,
    );
  });
});

// Each new pending batch must reach either rendering surface even while the
// recipient keeps older work unread. A reminder is not an acknowledgment.
describe('fresh reminder batches survive older unacknowledged work', () => {
  it.each(['normal', 'low'] as const)(
    'renders a fresh %s batch on both transports without repeating old claims',
    (urgency) => {
      const h = buildHarness(`fresh-${urgency}`);
      const lifecycle =
        urgency === 'normal' ? 'turn-interruptible' : 'turn-idle';
      h.emit(urgency, 'old');
      h.runtime.claimDelivery(h.sessionId, lifecycle);
      h.emit(urgency, 'new');
      const reserved = h.runtime.reserveDelivery(h.sessionId, lifecycle);
      expect(reserved).not.toBeNull();
      if (!reserved) throw new Error('Expected fresh reminder reservation');
      const hook = renderHookDelivery(reserved.claim, 'UserPromptSubmit', {
        socketPath: TEST_SOCKET_PATH,
      });
      const channel = renderChannelEvent(reserved.claim, {
        socketPath: TEST_SOCKET_PATH,
      });
      expect(hook?.hookSpecificOutput.additionalContext).toContain(
        expectedReminder(),
      );
      expect(channel.content).toContain(expectedReminder());
      expect(channel.meta['urgency']).toBe(urgency);
      expect(h.runtime.claimDelivery(h.sessionId, lifecycle)).toBeNull();
      h.runtime.commitDelivery(reserved.reservationId);
      expect(h.store.unreadEventsForSession(h.sessionId)).toHaveLength(2);
      expect(h.runtime.claimDelivery(h.sessionId, lifecycle)).toBeNull();
    },
  );
});

const reminderSizingCases = [
  { transport: 'hook', bodyLength: 1_721, ackInstruction: 'events ack' },
  { transport: 'channel', bodyLength: 9_842, ackInstruction: 'agentmon_ack' },
] as const;

interface RenderedDelivery {
  reserved: DeliveryClaim;
  text: string;
  moreDeferred: boolean;
}

async function deliverText(
  transport: (typeof reminderSizingCases)[number]['transport'],
  { runtime, sessionId }: Harness,
  socketPath: string,
): Promise<RenderedDelivery> {
  const server = createDaemonServer({ runtime, socketPath });
  await server.listen();
  try {
    if (transport === 'hook') {
      const flow = await reserveRenderAndCommitHookDelivery(
        sessionId,
        'turn-interruptible',
        socketPath,
        'UserPromptSubmit',
      );
      if (!flow) throw new Error('Expected a hook delivery');
      let text = '';
      await writeAndCommitHookDelivery(flow, (output) => {
        text = output.hookSpecificOutput.additionalContext;
      });
      return {
        reserved: flow.reservedClaim,
        text,
        moreDeferred: flow.moreDeferred,
      };
    }

    let delivery: RenderedDelivery | undefined;
    const outcome = await runChannelDeliveryCycle(
      sessionId,
      socketPath,
      (claim, moreDeferred) => {
        const { content } = renderChannelEvent(claim, {
          moreDeferred,
          socketPath,
        });
        delivery = { reserved: claim, text: content, moreDeferred };
        return Promise.resolve();
      },
      confirmingHost,
    );
    expect(outcome).toBe('surfaced');
    if (!delivery) throw new Error('Expected a channel delivery');
    return delivery;
  } finally {
    await server.close();
  }
}

describe('coalesced reminder sizing (issue #719)', () => {
  it.each(reminderSizingCases)(
    '$transport renders every reserved event and claims only surfaced work with a due reminder',
    async ({ transport, bodyLength, ackInstruction }) => {
      const h = buildHarness(`reminder-sizing-${transport}`);
      const firstBody = 'a'.repeat(bodyLength);
      const secondBody = 'b'.repeat(bodyLength);
      const firstId = h.emit('high', 'first', SETTLED, firstBody);
      const secondId = h.emit('high', 'second', SETTLED, secondBody);
      const reminderId = h.emit('normal', 'reminder');
      const socketPath = path.join(h.workspacePath, 'sizing.sock');
      const { reserved, text } = await deliverText(transport, h, socketPath);

      expect(text).toContain(`${expectedReminder()} Run `);
      expect(text.slice(text.lastIndexOf(expectedReminder()))).toContain(
        ackInstruction,
      );
      const renderedIds = [
        { id: firstId, body: firstBody },
        { id: secondId, body: secondBody },
      ]
        .filter(({ body }) => text.includes(body))
        .map(({ id }) => id);
      const committedIds = h.store
        .listDeliveryProjectionsForMonitor('docs-monitor', h.workspacePath)
        .filter(({ firstNotifiedAt }) => firstNotifiedAt !== undefined)
        .map(({ eventId }) => eventId);
      expect
        .soft(reserved.events.map(({ eventId }) => eventId))
        .toEqual(renderedIds);
      expect
        .soft(new Set(committedIds))
        .toEqual(new Set([...renderedIds, reminderId]));
      expect(renderedIds).toEqual([firstId]);
      expect(
        h.store.pendingEventsForSession(h.sessionId).map(({ id }) => id),
      ).toEqual([secondId]);
    },
  );

  it.each(
    reminderSizingCases.flatMap((settings) => [
      { ...settings, remainder: 'pending' },
      { ...settings, remainder: 'leased' },
    ]),
  )(
    '$transport renders every event from the retried reservation with the remainder $remainder',
    async ({ transport, bodyLength, ackInstruction, remainder }) => {
      const h = buildHarness(`reminder-race-${transport}`);
      const socketPath = path.join(h.workspacePath, 'sizing.sock');
      const firstBody = 'a'.repeat(300);
      const secondBody = 'b'.repeat(bodyLength);
      const thirdBody = 'c'.repeat(bodyLength);
      const firstId = h.emit(
        'high',
        'first',
        new Date(SETTLED.getTime() - 2_000),
        firstBody,
      );
      const secondId = h.emit(
        'high',
        'second',
        new Date(SETTLED.getTime() - 1_000),
        secondBody,
      );
      const thirdId = h.emit('high', 'third', SETTLED, thirdBody);
      const preview = h.runtime.previewSettledHighDelivery.bind(h.runtime);
      const reserve = h.runtime.reserveDelivery.bind(h.runtime);
      const snapshots: string[][] = [];
      const recordPreview = (events: DeliveryClaim['events']) => {
        snapshots.push(events.map(({ eventId }) => eventId));
      };
      if (transport === 'hook') {
        vi.spyOn(h.runtime, 'previewSettledHighDelivery').mockImplementation(
          (sessionId) => {
            const events = preview(sessionId);
            recordPreview(events);
            return events;
          },
        );
      } else {
        const previewDelivery = h.runtime.previewDelivery.bind(h.runtime);
        vi.spyOn(h.runtime, 'previewDelivery').mockImplementation((...args) => {
          const claim = previewDelivery(...args);
          recordPreview(claim?.events ?? []);
          return claim;
        });
      }

      let reminderId: string | undefined;
      let oversizedReservationId: string | undefined;
      const releaseSpy = vi.spyOn(h.runtime, 'releaseDelivery');
      const reserveSpy = vi
        .spyOn(h.runtime, 'reserveDelivery')
        .mockImplementation((sessionId, lifecycle, maxEvents, options) => {
          if (reserveSpy.mock.calls.length === 1) {
            const competing = reserve(sessionId, lifecycle, 1);
            expect(
              competing?.claim.events.map(({ eventId }) => eventId),
            ).toEqual([firstId]);
            reminderId = h.emit('normal', 'reminder');
            const oversized = reserve(sessionId, lifecycle, maxEvents, options);
            if (!oversized) throw new Error('Expected the first reservation');
            oversizedReservationId = oversized.reservationId;
            expect(
              oversized.claim.events.map(({ eventId }) => eventId),
            ).toEqual([secondId, thirdId]);
            expect(oversized.claim.coalescedReminder).toBe(expectedReminder());

            const events = oversized.claim.events;
            const isHook = transport === 'hook';
            const cap = isHook ? MAX_ADDITIONAL_CONTEXT : MAX_CHANNEL_CONTENT;
            const renderFooter = isHook
              ? renderHookReminderFooter
              : renderChannelReminderFooter;
            const footer = renderFooter(
              expectedReminder(),
              sessionId,
              socketPath,
            );
            const fits = (budget: number) =>
              isHook
                ? resolveHookClaimFit(
                    events,
                    sessionId,
                    socketPath,
                    false,
                    budget,
                  ).fits
                : resolveChannelClaimFit(events, false, budget).fits;
            expect(fits(cap - `\n\n${expectedReminder()}`.length)).toBe(true);
            expect(fits(cap - footer.length)).toBe(false);
            return oversized;
          }

          const retry = reserve(sessionId, lifecycle, maxEvents, options);
          if (remainder === 'leased') {
            const competing = reserve(sessionId, lifecycle, 1);
            expect(
              competing?.claim.events.map(({ eventId }) => eventId),
            ).toEqual([thirdId]);
          }
          return retry;
        });

      const { reserved, text, moreDeferred } = await deliverText(
        transport,
        h,
        socketPath,
      );
      const pendingIds = remainder === 'pending' ? [thirdId] : [];
      const renderedIds = [
        { id: firstId, body: firstBody },
        { id: secondId, body: secondBody },
        { id: thirdId, body: thirdBody },
      ]
        .filter(({ body }) => text.includes(body))
        .map(({ id }) => id);
      const committedIds = h.store
        .listDeliveryProjectionsForMonitor('docs-monitor', h.workspacePath)
        .filter(({ firstNotifiedAt }) => firstNotifiedAt !== undefined)
        .map(({ eventId }) => eventId);
      expect
        .soft(reserved.events.map(({ eventId }) => eventId))
        .toEqual(renderedIds);
      expect
        .soft(new Set(committedIds))
        .toEqual(new Set([...renderedIds, reminderId]));
      expect
        .soft(text.includes('more monitor updates are pending'))
        .toBe(remainder === 'pending');
      expect(reserveSpy.mock.calls.map(([, , maxEvents]) => maxEvents)).toEqual(
        [2, 1],
      );
      expect(releaseSpy.mock.calls).toEqual([[oversizedReservationId]]);
      expect(snapshots).toEqual([
        [firstId, secondId, thirdId],
        [],
        [secondId, thirdId],
        pendingIds,
      ]);
      expect(renderedIds).toEqual([secondId]);
      expect(text).toContain(`${expectedReminder()} Run `);
      expect(text.slice(text.lastIndexOf(expectedReminder()))).toContain(
        ackInstruction,
      );
      expect(preview(h.sessionId).map(({ eventId }) => eventId)).toEqual(
        pendingIds,
      );
      expect(moreDeferred).toBe(remainder === 'pending');
    },
  );
});
