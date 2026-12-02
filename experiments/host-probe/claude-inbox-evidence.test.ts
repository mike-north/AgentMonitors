/** Incomplete observations are preserved and contradictory evidence is rejected. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { launchProfile, launchArguments, observeBusy, receiverSightings, selfCheckVerdict, summarize, validateTrial } from './claude-inbox.mjs';

describe('evidence consistency', () => {
  it('does not preapprove sender tools', () => {
    expect(launchProfile('peer-idle', 'sender').allowed).toEqual([]);
    expect(launchArguments('peer-idle', 'sender', 'session')).not.toContain('--allowedTools');
  });
  for (const status of ['turn-timeout', 'turn-error', 'target-unavailable']) {
    it(`retains a received marker alongside ${status}`, async () => {
      const target = { events: [{ kind: 'marker', at: 200 }, ...(status === 'turn-error' ? [{ kind: 'turn-result', isError: true, at: 300 }] : [])], exited: status === 'target-unavailable' };
      const result = await observeBusy(target, 0, 0, 100, { wait: async predicate => Boolean(predicate()), now: () => 1000 });
      expect(result.status).toBe(status === 'turn-error' ? 'turn-error' : 'marker-observed');
      expect(result.turnStatus).toBe(status === 'turn-error' ? 'error' : status === 'turn-timeout' ? 'timeout' : 'target-unavailable');
      expect(receiverSightings(target.events, true, 100, result.markerDeadline)).toContainEqual({ kind: 'receiver-marker', frameType: 'assistant', subtype: null, phase: 'pending', elapsedFromSendMs: 100 });
    });
  }
  it('rejects an after-tool marker with no barrier and a timeout', () => {
    const rows = readFileSync(new URL('./results/claude-code-2.1.333-inbox-socket-sightings.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
    const row = structuredClone(rows.find(row => row.scenario === 'peer-busy'));
    const missingOnly = structuredClone(row);
    missingOnly.events = missingOnly.events.filter(event => event.kind !== 'barrier');
    expect(() => validateTrial(missingOnly)).toThrow();
    row.events = row.events.filter(event => event.kind !== 'barrier');
    row.observation = 'marker-timeout';
    expect(() => validateTrial(row)).toThrow();
    row.events = structuredClone(rows.find(row => row.scenario === 'peer-busy').events);
    expect(() => validateTrial(row)).toThrow();
    row.observation = 'marker-observed';
    row.events = row.events.filter(event => event.kind !== 'receiver-marker');
    expect(() => validateTrial(row)).toThrow();
  });
  it('rejects denied success and execution with no positive evidence', () => {
    const rows = readFileSync(new URL('./results/claude-code-2.1.333-inbox-socket-sightings.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
    // Fix the idle outcome while varying only the self-check facts in each counterexample.
    const source = { ...rows.find(row => row.scenario === 'peer-unguarded'), observation: 'idle-timeout' };
    expect(validateTrial(source)).toEqual(source);
    const denied = structuredClone(source);
    denied.events[0] = { kind: 'sender-result', status: 'reported-success', success: true, queuedUnread: true, errno: null };
    expect(() => validateTrial(denied)).toThrow();
    const executed = structuredClone(source);
    executed.guard = { selfCheck: 'executed', matchedDenial: false };
    expect(() => validateTrial(executed)).toThrow();
    const unsupportedDenial = structuredClone(source);
    unsupportedDenial.guard = { selfCheck: 'denied', matchedDenial: false };
    expect(() => validateTrial(unsupportedDenial)).toThrow();
    unsupportedDenial.guard = null;
    unsupportedDenial.events = [];
    expect(() => validateTrial(unsupportedDenial)).toThrow();
    const conflicting = structuredClone(source);
    conflicting.guard = { selfCheck: 'denied', matchedDenial: true };
    conflicting.events[0] = { kind: 'sender-result', status: 'reported-failure', success: false, queuedUnread: false, errno: 'ENOENT' };
    expect(() => validateTrial(conflicting)).toThrow();
    conflicting.guard.selfCheck = 'conflict';
    expect(validateTrial(conflicting)).toEqual(conflicting);
  });
  it('retains both denial and positive execution signals', () => {
    const failure = { kind: 'sender-result', success: false, errno: null };
    const transport = { kind: 'sender-result', success: false, errno: 'ENOENT' };
    expect(selfCheckVerdict(true, [failure])).toBe('denied');
    expect(selfCheckVerdict(false, [failure])).toBe('inconclusive');
    expect(selfCheckVerdict(false, [transport])).toBe('executed');
    expect(selfCheckVerdict(false, [{ kind: 'sender-result', success: null, errno: 'ENOENT' }])).toBe('inconclusive');
    expect(selfCheckVerdict(false, [{ kind: 'sender-result', success: false, errno: 'EACCES' }])).toBe('inconclusive');
    expect(selfCheckVerdict(true, [transport])).toBe('conflict');
    expect(selfCheckVerdict(true, [{ kind: 'receiver-marker' }])).toBe('conflict');
  });
  it('reproduces the committed summary from all module-relative sightings', () => {
    const rows = readFileSync(new URL('./results/claude-code-2.1.333-inbox-socket-sightings.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
    const summary = JSON.parse(readFileSync(new URL('./results/claude-code-2.1.333-inbox-socket.json', import.meta.url), 'utf8'));
    expect(summarize(rows, '2.1.333')).toEqual(summary);
  });
});
