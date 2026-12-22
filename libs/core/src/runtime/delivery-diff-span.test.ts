/**
 * The delta each event is delivered with spans from what the recipient was
 * last shown, not from where its cursor stood when the event was stored
 * (issue #881), and the stored delta is the rendered one.
 *
 * Expected deltas are written by hand from the 002 §5.2 line-diff format.
 *
 * @see ../../../../docs/specs/002-runtime-delivery.md §1.1.2 (cursor, delivery-time spans)
 * @see ../../../../docs/specs/002-runtime-delivery.md §1.1.7 (baseline strategies)
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { SourceRegistry } from '../observation/registry.js';
import type { Urgency } from '../schema/types.js';
import { createDb } from '../storage/db.js';
import { buildTextDiff } from './diff.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';
import type { DeliveryClaim, DeliveryLifecycle } from './types.js';

type Strategy = 'incremental' | 'net';

const MONITOR = 'watcher';
const OBJECT = 'obj-1';
/** Longer than the 15s claim-time settle window for high urgency (002 §9.1). */
const SETTLE_MS = 20_000;
const CLAIM_TTL_MS = 30 * 60_000;

const tempDirs: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** `- 1: before` / `+ 1: after`, the 002 §5.2 delta between one-line states. */
const step = (before: string, after: string) => `- 1: ${before}\n+ 1: ${after}`;

function setup(strategy: Strategy) {
  const workspace = mkdtempSync(path.join(tmpdir(), 'agentmon-span-'));
  tempDirs.push(workspace);
  const db = createDb(path.join(workspace, 'agentmon.db'));
  const store = new RuntimeStore(db);
  const runtime = new AgentMonitorRuntime(store, new SourceRegistry());
  const open = (host: string) =>
    store.openSession({
      adapter: 'claude-code',
      hostSessionId: host,
      agentIdentity: host,
      role: 'lead',
      workspacePath: workspace,
      hookStatePath: path.join(workspace, `${host}.json`),
    }).id;
  const wait = (ms = SETTLE_MS) => vi.advanceTimersByTime(ms);
  /** Store one observation of {@link OBJECT}, one second after the last. */
  const emit = (content: string, urgency: Urgency = 'high'): string => {
    wait(1_000);
    const previous = store.latestSnapshot(MONITOR, OBJECT, workspace);
    return store.insertEvent(
      {
        workspacePath: workspace,
        monitorId: MONITOR,
        sourceName: 'manual',
        urgency,
        title: content,
        body: '',
        summary: content,
        payload: {},
        snapshotMetadata: {},
        snapshotText: content,
        diffText: previous ? buildTextDiff(previous.content, content) : null,
        objectKey: OBJECT,
        baselineStrategy: strategy,
        queryScope: {},
        tags: [],
        createdAt: new Date(),
      },
      { previousContent: previous?.content ?? null },
    ).id;
  };
  const persisted = (session: string, eventId: string) =>
    store.perRecipientDiffsForSession(session, [eventId]).get(eventId);
  /** Claim, requiring each stored delta to be the one the claim rendered. */
  const claim = (
    session: string,
    maxEvents?: number,
    lifecycle: DeliveryLifecycle = 'turn-interruptible',
  ) => {
    const result = runtime.claimDelivery(session, lifecycle, maxEvents);
    for (const event of result?.events ?? []) {
      const stored =
        persisted(session, event.eventId) ??
        store.getEventById(event.eventId).diffText;
      expect(event.diffText ?? '').toBe(stored ?? '');
    }
    return result;
  };
  /** Bring every session to `base`. */
  const catchUp = (...sessions: string[]) => {
    emit('base');
    wait();
    for (const session of sessions) {
      claim(session);
      runtime.acknowledgeSession(session);
    }
  };
  return {
    client: (db as unknown as { $client: Database.Database }).$client,
    store,
    runtime,
    open,
    wait,
    emit,
    claim,
    catchUp,
    persisted,
  };
}

/** `[title, delta]` for each rendered event. */
const shown = (claim: DeliveryClaim | null | undefined) =>
  claim?.events.map((event) => [event.title, event.diffText]);

describe('delivered deltas span from what the recipient was shown (issue #881)', () => {
  it('incremental shows each single step, including a revert', () => {
    const h = setup('incremental');
    const session = h.open('s');
    h.catchUp(session);
    const ids = ['v1', 'v2', 'base'].map((content) => h.emit(content));
    h.wait();

    const steps = [step('base', 'v1'), step('v1', 'v2'), step('v2', 'base')];
    const preview = h.runtime.previewSettledHighDelivery(session);
    expect(preview.map((event) => event.diffText)).toEqual(steps);
    const claim = h.claim(session);
    expect(claim?.events).toEqual(preview);
    expect(ids.map((id) => h.persisted(session, id))).toEqual(steps);
  });

  it('a capped incremental claim continues from the last step it showed', () => {
    const h = setup('incremental');
    const session = h.open('s');
    h.catchUp(session);
    for (const content of ['v1', 'v2', 'v3']) h.emit(content);
    h.wait();
    expect(shown(h.claim(session, 1))).toEqual([['v1', step('base', 'v1')]]);
    expect(shown(h.claim(session))).toEqual([
      ['v2', step('v1', 'v2')],
      ['v3', step('v2', 'v3')],
    ]);
  });

  it.each(['net', 'incremental'] as const)(
    '%s: a change claimed while the next one settles is not replayed',
    (strategy) => {
      const h = setup(strategy);
      const session = h.open('s');
      h.catchUp(session);
      h.emit('v1');
      h.wait();
      const second = h.emit('v2');
      expect(shown(h.claim(session))).toEqual([['v1', step('base', 'v1')]]);
      h.wait();
      expect(shown(h.claim(session))).toEqual([['v2', step('v1', 'v2')]]);
      expect(h.persisted(session, second)).toBe(step('v1', 'v2'));
    },
  );

  it('net: a revert after a claim is shown as a revert', () => {
    const h = setup('net');
    const session = h.open('s');
    h.catchUp(session);
    h.emit('v1');
    h.wait();
    h.emit('base');
    h.claim(session);
    h.wait();
    expect(shown(h.claim(session))).toEqual([['base', step('v1', 'base')]]);
  });

  it('net: a collapse after an in-flight reservation commits renders what it stores', () => {
    const h = setup('net');
    const session = h.open('s');
    h.catchUp(session);
    h.emit('v1');
    h.wait();
    const reserved = h.runtime.reserveDelivery(session, 'turn-interruptible');
    h.emit('v2');
    const last = h.emit('v3');
    h.runtime.commitDelivery(reserved?.reservationId ?? '');
    h.wait();
    expect(shown(h.claim(session))).toEqual([['v3', step('v1', 'v3')]]);
    expect(h.persisted(session, last)).toBe(step('v1', 'v3'));
  });

  it('two reservations in flight each store the delta they rendered', () => {
    const h = setup('net');
    const session = h.open('s');
    h.catchUp(session);
    const first = h.emit('v1');
    h.wait();
    const a = h.runtime.reserveDelivery(session, 'turn-interruptible');
    h.emit('v2');
    const second = h.emit('v3');
    h.wait();
    const b = h.runtime.reserveDelivery(session, 'turn-interruptible');
    // The first push has not landed, so the second cannot assume it was seen.
    expect(shown(b?.claim)).toEqual([['v3', step('base', 'v3')]]);

    h.runtime.commitDelivery(a?.reservationId ?? '');
    h.runtime.commitDelivery(b?.reservationId ?? '');
    expect(h.persisted(session, first)).toBe(step('base', 'v1'));
    expect(h.persisted(session, second)).toBe(step('base', 'v3'));
    h.emit('v4');
    h.wait();
    expect(shown(h.claim(session))).toEqual([['v4', step('v3', 'v4')]]);
  });

  it.each(['release', 'expiry'] as const)(
    'a reservation ended by %s stores nothing and is planned again',
    (end) => {
      const h = setup('incremental');
      const session = h.open('s');
      h.catchUp(session);
      h.emit('v1');
      const second = h.emit('v2');
      h.wait();
      const reserved = h.runtime.reserveDelivery(
        session,
        'turn-interruptible',
        1,
      );
      expect(shown(reserved?.claim)).toEqual([['v1', step('base', 'v1')]]);
      const before = h.persisted(session, second);
      if (end === 'release') {
        h.runtime.releaseDelivery(reserved?.reservationId ?? '');
      } else {
        h.wait(10 * 60_000);
        expect(
          h.runtime.commitDelivery(reserved?.reservationId ?? ''),
        ).toBeNull();
      }
      expect(h.persisted(session, second)).toBe(before);
      expect(shown(h.claim(session))).toEqual([
        ['v1', step('base', 'v1')],
        ['v2', step('v1', 'v2')],
      ]);
    },
  );

  it('events shown again after claim expiry keep their first delta', () => {
    const h = setup('incremental');
    const session = h.open('s');
    h.catchUp(session);
    h.emit('v1');
    h.emit('v2');
    h.wait();
    h.claim(session);
    h.wait(CLAIM_TTL_MS);
    h.emit('v3');
    h.wait();
    expect(shown(h.claim(session))).toEqual([
      ['v1', step('base', 'v1')],
      ['v2', step('v1', 'v2')],
      ['v3', step('v2', 'v3')],
    ]);
  });

  it('a reminder stores the steps a later recap shows', () => {
    const h = setup('incremental');
    const session = h.open('s');
    h.catchUp(session);
    for (const content of ['v1', 'v2', 'base']) h.emit(content, 'normal');
    expect(h.claim(session)?.events).toEqual([]);
    const recap = h.claim(session, undefined, 'post-compact');
    expect(shown(recap)).toEqual([
      ['v1', step('base', 'v1')],
      ['v2', step('v1', 'v2')],
      ['base', step('v2', 'base')],
    ]);
  });

  it.each([
    ['net', [['v2', step('base', 'v2')]]],
    [
      'incremental',
      [
        ['v1', step('base', 'v1')],
        ['v2', step('v1', 'v2')],
      ],
    ],
  ] as const)(
    '%s: events older than the cursor are never diffed backwards from it',
    (strategy, expected) => {
      const h = setup(strategy);
      const session = h.open('s');
      h.catchUp(session);
      h.emit('v1', 'low');
      h.emit('v2', 'low');
      const high = h.emit('v3');
      h.wait();
      expect(shown(h.claim(session))).toEqual([['v3', step('base', 'v3')]]);
      h.runtime.acknowledgeSession(session, [high]);
      expect(shown(h.claim(session, undefined, 'post-compact'))).toEqual(
        expected,
      );
    },
  );

  it('sessions at different cursors each get their own span', () => {
    const h = setup('net');
    const live = h.open('live');
    const away = h.open('away');
    h.catchUp(live, away);
    h.emit('v1');
    h.wait();
    h.emit('v2');
    expect(shown(h.claim(live))).toEqual([['v1', step('base', 'v1')]]);
    h.wait();
    expect(shown(h.claim(live))).toEqual([['v2', step('v1', 'v2')]]);
    expect(shown(h.claim(away))).toEqual([['v2', step('base', 'v2')]]);
  });

  it('rows without a recipient cursor or delta fall back to the shared delta', () => {
    const h = setup('incremental');
    const session = h.open('s');
    h.catchUp(session);
    h.emit('v1');
    h.wait();
    // Rows from before per-recipient deltas and cursors were recorded.
    h.client.exec(`
      UPDATE session_event_state SET diff_text = NULL;
      DELETE FROM session_object_cursor;
    `);
    expect(
      shown(h.runtime.previewDelivery(session, 'turn-interruptible')),
    ).toEqual([['v1', step('base', 'v1')]]);
    expect(shown(h.claim(session))).toEqual([['v1', step('base', 'v1')]]);
  });
});
