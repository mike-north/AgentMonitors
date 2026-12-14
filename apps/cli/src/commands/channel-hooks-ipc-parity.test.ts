/**
 * Static parity check for issue #270 ("Prove and document hooks-only (no-MCP)
 * operation as a first-class mode").
 *
 * This is DELIBERATELY separate from the "hooks-only delivery parity"
 * integration test in `cli.integration.test.ts`, which proves the full
 * lifecycle works with ZERO reference to the channel/MCP code path. This file
 * covers the other half of acceptance criterion 2 (capability parity): it
 * inspects channel.ts's SOURCE TEXT via `readFileSync` — it never imports or
 * executes channel.ts, so no `@modelcontextprotocol/sdk` is loaded and no MCP
 * server is started anywhere in this file — to confirm that the `agentmon_ack`
 * tool handler and the channel's outbound push share daemon IPC with the
 * hooks-only `events ack` and `hook deliver` CLI commands.
 *
 * Both transports use `events.ack`, `hook.reserve`, `hook.commit`, and
 * `hook.release`. Channel delivery drives these methods through the CLI
 * delivery driver (006 §2.2).
 *
 * @see docs/specs/006-agent-integration.md §2 and §4.3 (the agentmon_ack tool)
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DeliveryClaim, DeliveryEventSummary } from '@agentmonitors/core';
import { renderChannelEvent } from '../channel-render.js';
import { renderHookDelivery } from '../hook-deliver-render.js';
import { buildEventBlock } from '../delivery-event-render.js';

const CHANNEL_SOURCE = readFileSync(
  path.resolve(__dirname, 'channel.ts'),
  'utf-8',
);
const EVENTS_SOURCE = readFileSync(
  path.resolve(__dirname, 'events.ts'),
  'utf-8',
);
const HOOK_SOURCE = readFileSync(path.resolve(__dirname, 'hook.ts'), 'utf-8');
const DRIVER_SOURCE = readFileSync(
  path.resolve(__dirname, '../delivery-core.ts'),
  'utf-8',
);

/** True if `source` imports `name` from the shared runtime-client module. */
function importsFromRuntimeClient(source: string, name: string): boolean {
  return new RegExp(
    `import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*'\\.\\.?/runtime-client\\.js'`,
  ).test(source);
}

describe('agentmon_ack MCP tool vs. hooks-only CLI: shared daemon-IPC plumbing (static, issue #270)', () => {
  it('both transports delegate sized reservations to the same function', () => {
    expect(HOOK_SOURCE).toMatch(/\breturn\s+reserveSizedDelivery\s*\(/);
    expect(CHANNEL_SOURCE).toMatch(/\brunDeliveryCycle\s*\(/);
    expect(CHANNEL_SOURCE).toMatch(/\bsocketDeliveryReservationSource\s*\(/);
    expect(DRIVER_SOURCE).toMatch(/\breserveSizedDeliveryForSelection\s*\(/);

    const reservationSource = readFileSync(
      path.resolve(__dirname, '../reserve-sized-delivery.ts'),
      'utf-8',
    );
    expect(reservationSource).toMatch(
      /\breturn\s+reserveSizedDeliveryForSelection\s*\(/,
    );
    for (const name of [
      'previewSettledHighDeliveryClient',
      'previewCoalescedReminderClient',
      'reserveDeliveryClient',
      'releaseDeliveryClient',
    ]) {
      expect(importsFromRuntimeClient(reservationSource, name), name).toBe(
        true,
      );
      expect(reservationSource).toMatch(new RegExp(`\\b${name}\\s*\\(`));
    }
  });

  it('the agentmon_ack tool handler (channel.ts) and `events ack` (events.ts) both call acknowledgeEventsClient from the same module', () => {
    expect(
      importsFromRuntimeClient(CHANNEL_SOURCE, 'acknowledgeEventsClient'),
    ).toBe(true);
    expect(
      importsFromRuntimeClient(EVENTS_SOURCE, 'acknowledgeEventsClient'),
    ).toBe(true);
    // Not just imported — actually invoked by both ack handlers.
    // (Whitespace-tolerant so a formatter reflow can't break the assertion.)
    expect(CHANNEL_SOURCE).toMatch(/await\s+acknowledgeEventsClient\s*\(/);
    expect(EVENTS_SOURCE).toMatch(/await\s+acknowledgeEventsClient\s*\(/);
  });

  it('channel and hook output share the daemon reservation protocol', () => {
    // Reservation and commit share the runtime delivery decision (006 §4.5.1).
    expect(
      importsFromRuntimeClient(CHANNEL_SOURCE, 'commitDeliveryClient'),
    ).toBe(true);
    expect(CHANNEL_SOURCE).toMatch(/commitDeliveryClient\s*\(/);
    expect(CHANNEL_SOURCE).not.toMatch(/claimDeliveryClient/);
    expect(HOOK_SOURCE).toMatch(/await\s+reserveDeliveryWithCleanup\s*\(/);
    expect(importsFromRuntimeClient(HOOK_SOURCE, 'commitDeliveryClient')).toBe(
      true,
    );
    expect(HOOK_SOURCE).toMatch(/commitDeliveryClient\s*\(/);
    expect(HOOK_SOURCE).toMatch(/releaseWithinHookDeadline\(sized\.release\)/);

    // The manual `hook claim` command applies the claim directly (005 §12).
    expect(importsFromRuntimeClient(HOOK_SOURCE, 'claimDeliveryClient')).toBe(
      true,
    );
    expect(HOOK_SOURCE).toMatch(/await\s+claimDeliveryClient\s*\(/);
  });
});

/**
 * Rendering parity (issue #436): the two injecting transports must surface the
 * SAME event content — the channel is a rendering surface over the same
 * semantics, "only the surface" differs (006 §6). This exercises the REAL
 * renderers (`renderHookDelivery` and `renderChannelEvent`) against one shared
 * `DeliveryClaim`, not a hand-built approximation, and asserts both emit the
 * transport-shared per-event block (`buildEventBlock`): title + monitor body +
 * bounded change summary. Test data is ASCII with no tag-breakout or control
 * characters, so both transports' per-field sanitizers are identity here and the
 * blocks are byte-identical — isolating the parity contract from the transports'
 * distinct content-safety rules.
 */
describe('channel vs hook-deliver: rendering parity for the same event (issue #436)', () => {
  const identity = (value: string): string => value;

  function makeEvent(
    overrides: Partial<DeliveryEventSummary> = {},
  ): DeliveryEventSummary {
    return {
      eventId: 'e1',
      monitorId: 'merge-queue',
      title: 'A PR is ready to merge',
      summary: 'A PR is ready to merge',
      urgency: 'high',
      createdAt: '2026-07-18T00:00:00.000Z',
      body: 'Review the PR, then squash-merge it if CI is green.',
      diffText: '- label: needs-review\n+ label: ready-to-merge',
      ...overrides,
    };
  }

  function makeHighClaim(event: DeliveryEventSummary): DeliveryClaim {
    return {
      sessionId: 's1',
      mode: 'delivery',
      urgency: 'high',
      lifecycle: 'turn-interruptible',
      message: event.title,
      unreadCounts: { low: 0, normal: 0, high: 1, total: 1 },
      events: [event],
    };
  }

  it('both transports render the identical per-event block (title + body + bounded diff)', () => {
    const event = makeEvent();
    const claim = makeHighClaim(event);
    const expectedBlock = buildEventBlock(event, identity);

    const hook = renderHookDelivery(claim, 'UserPromptSubmit');
    const hookContext = hook?.hookSpecificOutput.additionalContext ?? '';
    const { content: channelContent } = renderChannelEvent(claim);

    // The shared block appears verbatim in BOTH surfaces.
    expect(hookContext).toContain(expectedBlock);
    expect(channelContent).toContain(expectedBlock);

    // Concretely: title, monitor body, and change summary all reach both.
    for (const surface of [hookContext, channelContent]) {
      expect(surface).toContain('A PR is ready to merge');
      expect(surface).toContain(
        'Review the PR, then squash-merge it if CI is green.',
      );
      expect(surface).toContain('Changes:');
      expect(surface).toContain('+ label: ready-to-merge');
    }
  });
});
