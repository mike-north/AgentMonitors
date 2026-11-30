/** Pin the distinctions between accepted input, observable effects, and client-side timing. */
import { describe, expect, it } from 'vitest';
import { classifyTrial } from './codex-idle-race-analysis.mjs';

/** RPC labels identify the caller's intent independently of the returned turn ID. */
const reply = (seq: number, label: string, turnId?: string) => ({
  seq,
  label,
  turnId,
  event: 'reply',
  outcome: 'success',
});

/** A raw user-role item identifies recorded input. An assistant item identifies an echo. */
const marker = (
  seq: number,
  turnId: string | undefined,
  marker: string,
  role = 'user',
) => ({
  seq,
  turnId,
  client: 'user',
  event: 'notification',
  method: role === 'user' ? 'rawResponseItem/completed' : 'item/completed',
  sightings: [{ marker, role }],
});

describe('Codex idle race receipt classification', () => {
  it('uses raw input order for a shared turn and distinguishes the status timing on the delivery connection', () => {
    const classify = (first: string, second: string, activeSeq: number) =>
      classifyTrial({
        method: 'turn/start',
        trace: [
          { seq: 12, label: 'user', event: 'send' },
          { seq: 15, label: 'delivery', event: 'send' },
          reply(17, 'user', 'T'),
          reply(20, 'delivery', 'T'),
          {
            seq: 16,
            client: 'user',
            event: 'notification',
            method: 'thread/status/changed',
            status: 'active',
          },
          {
            seq: activeSeq,
            client: 'delivery',
            event: 'notification',
            method: 'thread/status/changed',
            status: 'active',
          },
          {
            seq: 24,
            client: 'user',
            event: 'notification',
            method: 'turn/started',
            turnId: 'T',
          },
          marker(25, 'T', first),
          marker(26, 'T', second),
        ],
      });
    expect(classify('user', 'delivery', 18)).toMatchObject({
      wake: 'user-first shared turn',
      active: 'send → reply',
    });
    expect(classify('delivery', 'user', 22)).toMatchObject({
      wake: 'delivery-first shared turn',
      active: 'after reply',
    });
  });

  it('leaves shared turn origin unknown with no ordering evidence and distinguishes separate turns', () => {
    const trace = [reply(1, 'user', 'U'), reply(2, 'delivery', 'U')];
    expect(classifyTrial({ method: 'turn/start', trace }).wake).toBe(
      'shared turn, origin unknown',
    );
    expect(
      classifyTrial({
        method: 'turn/start',
        trace: [trace[0], reply(2, 'delivery', 'D')],
      }).wake,
    ).toBe('separate turns');
  });

  it('keeps an idle history recording distinct from user-turn input and a follow-up-only echo', () => {
    expect(
      classifyTrial({
        method: 'thread/inject_items',
        trace: [
          marker(1, 'history', 'delivery'),
          reply(2, 'delivery'),
          reply(3, 'user', 'U'),
          reply(4, 'follow-up', 'F'),
          marker(5, 'F', 'delivery', 'assistant'),
        ],
      }),
    ).toMatchObject({
      acceptance: 'success',
      raw: 'other ID',
      echo: 'follow-up only',
    });
    expect(
      classifyTrial({
        method: 'thread/inject_items',
        trace: [
          reply(1, 'user', 'U'),
          reply(2, 'delivery'),
          marker(3, 'U', 'delivery'),
          marker(4, 'U', 'delivery', 'assistant'),
        ],
      }),
    ).toMatchObject({
      acceptance: 'success',
      raw: 'user turn',
      echo: 'user turn',
    });
  });

  it('leaves observed marker attribution unknown when the user reply has no turn ID', () => {
    const sightings = [
      reply(2, 'delivery'),
      marker(3, 'recorded', 'delivery'),
      marker(4, 'model-turn', 'delivery', 'assistant'),
    ];
    for (const trace of [sightings, [reply(1, 'user'), ...sightings]]) {
      expect(
        classifyTrial({ method: 'thread/inject_items', trace }),
      ).toMatchObject({
        raw: 'unknown',
        echo: 'unknown',
      });
    }
  });

  it('keeps marker sightings without notification turn IDs observable but unattributed', () => {
    const sightings = [
      reply(2, 'delivery'),
      marker(3, undefined, 'delivery'),
      marker(4, undefined, 'delivery', 'assistant'),
    ];
    for (const trace of [sightings, [reply(1, 'user', 'U'), ...sightings]]) {
      expect(
        classifyTrial({ method: 'thread/inject_items', trace }),
      ).toMatchObject({
        raw: 'unknown',
        echo: 'unknown',
      });
    }
  });

  it('reports the numeric code of a rejected delivery without treating a missing reply as rejection', () => {
    expect(
      classifyTrial({
        method: 'turn/start',
        trace: [
          {
            seq: 1,
            label: 'delivery',
            event: 'reply',
            outcome: 'error',
            code: -32602,
          },
        ],
      }).acceptance,
    ).toBe('error -32602');
    expect(
      classifyTrial({
        method: 'turn/start',
        trace: [],
      }).acceptance,
    ).toBe('no reply');
  });
});
