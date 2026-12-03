/** Wait outcomes distinguish failed streams, completed exits, and idle timeouts. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { observeIdle, summarize, validateTrial, waitUntil } from './claude-inbox.mjs';

describe('wait outcomes', () => {
  it('refuses a true predicate when the stream has failed', async () => {
    let evaluated = false;
    expect(await waitUntil(() => { evaluated = true; return true; }, { failed: true, exited: false }, 100)).toBe(false);
    expect(evaluated).toBe(false);
  });
  it('accepts a completed predicate on a normally exited session', async () => {
    expect(await waitUntil(() => true, { failed: false, exited: true }, 100)).toBe(true);
  });
  it('distinguishes a marker from an idle timeout and target loss', async () => {
    const target = { events: [], failed: false, exited: false };
    expect(await observeIdle(target, 0, 1, { wait: async () => false })).toBe('idle-timeout');
    expect(await observeIdle(target, 0, 1, { wait: async () => true })).toBe('marker-observed');
    expect(await observeIdle({ ...target, failed: true }, 0, 1, { wait: async () => true })).toBe('target-unavailable');
  });
  it('rejects idle timeout with a marker and preserves distinct summary observations', () => {
    const sample = JSON.parse(readFileSync(new URL('./fixtures/synthetic-sighting.json', import.meta.url), 'utf8'));
    const marker = { ...sample, observation: 'marker-observed' };
    expect(validateTrial(marker)).toEqual(marker);
    expect(() => validateTrial({ ...marker, observation: 'idle-timeout' })).toThrow();
    const timeout = { ...sample, events: sample.events.filter(event => event.kind !== 'receiver-marker'), observation: 'idle-timeout' };
    expect(summarize([marker, timeout], '2.1.333').trials.map(trial => [trial.outcome, trial.observation])).toEqual([['received', 'marker-observed'], ['no-receiver-evidence', 'idle-timeout']]);
    expect(() => validateTrial({ ...timeout, observation: 'idle-observed' })).toThrow();
    expect(() => validateTrial({ ...timeout, observation: 'marker-observed' })).toThrow();
    expect(() => validateTrial({ ...timeout, observation: 'marker-timeout' })).toThrow();
  });
  it('does not apply idle timeout to a busy scenario', () => {
    const rows = readFileSync(new URL('./results/claude-code-2.1.333-inbox-socket-sightings.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
    const busy = structuredClone(rows.find(row => row.scenario === 'peer-busy'));
    busy.events = busy.events.filter(event => event.kind !== 'receiver-marker');
    busy.observation = 'idle-timeout';
    expect(() => validateTrial(busy)).toThrow();
  });
  it('accepts idle timeouts across external and denied-control scenarios', () => {
    const rows = readFileSync(new URL('./results/claude-code-2.1.333-inbox-socket-sightings.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
    for (const scenario of ['external-idle', 'external-held', 'peer-unguarded']) {
      const row = { ...rows.find(row => row.scenario === scenario), observation: 'idle-timeout' };
      expect(validateTrial(row)).toEqual(row);
      expect(summarize([row], '2.1.333').trials[0]).toMatchObject({ observation: 'idle-timeout', outcome: 'no-receiver-evidence' });
    }
  });
});
