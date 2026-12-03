/** Contract tests for the isolated Claude inbox diagnostic. */
import { describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorizeTarget, parseSighting, sanitizedSighting, sessionEnvironment, sessionSettings, sessionAllowedTools, summarize, sendExternal, reduceTrial, streamObservation, redactReceipt, classifyReceipt, formatProbeError, ProbeError, startupFailure, observeBusy, receiverSightings } from './claude-inbox.mjs';

/** A complete redacted sighting exercises the same schema as a recorded trial. */
function trial(scenario, events = [], socket = null) {
  return { scenario, auth: false, version: '2.1.333', model: 'haiku', platform: 'darwin', sourceSha256: 'a'.repeat(64), tokenPresent: false, tokenLength: 0, events, socket, config: { target: { tools: [], allowed: [], inventory: [], permissionMode: 'default', inbound: 'accept' }, sender: null, deny: ['ListAgents'], noSessionPersistence: true, strictMcpConfig: true, projectSettingsOnly: true, teamEnvRemoved: true }, guard: null, observation: null };
}

describe('inbox probe boundaries', () => {
  const sighting = { session_id: 'owned', socket: '/tmp/owned.sock', token: 'secret' };
  it('parses only a complete SessionStart sighting', () => {
    expect(parseSighting(JSON.stringify(sighting))).toEqual(sighting);
    expect(() => parseSighting('{}')).toThrow();
    expect(() => parseSighting('not json with token secret')).toThrow('Invalid SessionStart sighting');
  });
  it('refuses unknown paths, the inherited socket, and mismatched session identities before connecting', () => {
    const connect = vi.fn();
    for (const [path, id, inherited] of [
      ['/tmp/other.sock', 'owned', ''],
      ['/tmp/owned.sock', 'owned', '/tmp/owned.sock'],
      ['/tmp/owned.sock', 'other', ''],
    ]) {
      expect(() => authorizeTarget(sighting, path, id, inherited, connect)).toThrow();
    }
    expect(connect).not.toHaveBeenCalled();
  });
  it('removes inherited socket authority and denies discovery in both sessions', () => {
    expect(sessionEnvironment({ CLAUDE_CODE_MESSAGING_SOCKET: 'path', CLAUDE_CODE_MESSAGING_TOKEN: 'secret', KEEP: 'yes' })).toEqual({ KEEP: 'yes' });
    expect(sessionSettings('refuse').permissions.deny).toContain('ListAgents');
    expect(sessionSettings('accept').permissions.deny).toContain('ListAgents');
  });
  it('limits target and sender tool grants to their respective roles', () => {
    expect(sessionAllowedTools('target')).toEqual(['Bash(sleep:*)', 'Agent', 'Task']);
    expect(sessionAllowedTools('sender')).toEqual(['SendMessage']);
    expect(() => sessionAllowedTools('other')).toThrow();
  });
  it('reports fixed failure messages and stages without exposing arbitrary error contents', () => {
    expect(formatProbeError('target startup', new ProbeError('Target startup not observed'))).toBe('Inbox probe failed at target startup: Target startup not observed');
    expect(formatProbeError('target startup', new Error('token secret from frame'))).toBe('Inbox probe failed at target startup: Unexpected error');
    expect(startupFailure('Target', { exited: true, exitCode: 1 })).toBe('Target startup not observed (process exited with code 1)');
    expect(startupFailure('Target', { spawnError: 'ENOENT' })).toBe('Target startup not observed (executable not found)');
  });
  it('reports a CLI validation failure without starting a host', () => {
    const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-idle'], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('scenario validation: Invalid scenario or options');
  });
  it('reaches the target spawn without a pre-spawn error and diagnoses a missing executable', () => {
    const dir = mkdtempSync(join(import.meta.dirname, '.inbox-spawn-test-'));
    try {
      const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-idle', join(dir, 'sightings.jsonl')], {
        encoding: 'utf8', env: { ...process.env, PATH: dir, TMPDIR: dir }, timeout: 5000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('target startup: Target startup not observed (executable not found)');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('retains only token presence and length', () => {
    const value = sanitizedSighting(sighting);
    expect(value).toEqual({ tokenPresent: true, tokenLength: 6 });
    expect(JSON.stringify(value)).not.toContain('secret');
  });
  it('preserves each observed outcome without treating connection as delivery', () => {
    const marker = { kind: 'receiver-marker', frameType: 'assistant', subtype: null, phase: 'idle', elapsedFromSendMs: 1 };
    const peer = trial('peer-idle', [{ kind: 'sender-result', status: 'reported-success', success: true, queuedUnread: true, errno: null }, marker]);
    peer.guard = { allowedCalls: 1 };
    const trials = [peer, trial('external-idle', [], { connection: 'connected', write: 'flushed', termination: 'peer-closed', replyBytes: 0 })];
    expect(summarize(trials, '2.1.333').trials.map(value => value.outcome)).toEqual(['received', 'no-receiver-evidence']);
  });
  it('reduces independent receipt, timing and connection evidence without inventing delivery', () => {
    expect(reduceTrial({ scenario: 'external-idle', socket: { outcome: 'connected', replyBytes: 0 }, events: [] }).outcome).toBe('no-receiver-evidence');
    expect(reduceTrial({ scenario: 'external-gone', socket: { outcome: 'ECONNREFUSED' }, events: [] }).outcome).toBe('ECONNREFUSED');
    expect(reduceTrial({ scenario: 'external-gone', socket: { outcome: 'ENOENT' }, events: [] }).outcome).toBe('ENOENT');
    expect(reduceTrial({ scenario: 'peer-gone', events: [{ kind: 'sender-result', status: 'not-sent' }] }).outcome).toBe('not-sent');
    expect(reduceTrial({ scenario: 'peer-idle', events: [{ kind: 'receiver-marker' }] }).outcome).toBe('received');
    expect(reduceTrial({ scenario: 'peer-busy', events: [{ kind: 'receiver-marker', phase: 'busy' }] }).outcome).toBe('received-during-tool');
    expect(reduceTrial({ scenario: 'peer-subagent', events: [{ kind: 'receiver-marker', phase: 'after-tool' }] }).outcome).toBe('lead-received-after-tool');
    expect(reduceTrial({ scenario: 'external-held', events: [] }).outcome).toBe('no-receiver-evidence');
    expect(reduceTrial({ scenario: 'peer-busy', events: [{ kind: 'receiver-input', frameType: 'user', subtype: null }] }).outcome).toBe('input-seen-no-reply');
    expect(reduceTrial({ scenario: 'peer-busy', events: [{ kind: 'receiver-input' }, { kind: 'receiver-marker', phase: 'after-tool' }] }).outcome).toBe('received-after-tool');
    const gone = trial('external-gone', [], { connection: 'ENOENT', write: 'not-attempted', termination: 'error', replyBytes: 0 });
    expect(summarize([gone], '2.1.333').trials[0]).toMatchObject({ outcome: 'no-receiver-evidence', socket: { connection: 'ENOENT' } });
  });
  it('extracts marker and tool boundaries without storing stream text or token', () => {
    expect(streamObservation({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'sleep 20' } }] } }, 'MARK')).toEqual([{ kind: 'tool-start', tool: 'Bash', id: null, parent: null, sleep: true }]);
    expect(JSON.stringify(streamObservation({ type: 'assistant', message: { content: [{ type: 'text', text: 'MARK secret' }] } }, 'MARK'))).not.toContain('secret');
    expect(streamObservation({ type: 'assistant', parent_tool_use_id: 'child', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'sleep 20' } }, { type: 'text', text: 'MARK' }] } }, 'MARK')).toEqual([{ kind: 'subagent-tool-start', tool: 'Bash', id: null, parent: 'child', sleep: true }]);
    expect(streamObservation({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'Not sent: target gone' }] }] } }, 'MARK')).toEqual([{ kind: 'tool-result', id: null }]);
  });
  it('records marker presence in non-assistant frames without retaining their contents', () => {
    const user = { type: 'user', message: { content: [{ type: 'text', text: 'private MARK payload' }] } };
    expect(streamObservation(user, 'MARK')).toEqual([{ kind: 'receiver-input', frameType: 'user', subtype: null }]);
    const system = { type: 'system', subtype: 'notice', data: { text: 'private MARK payload' } };
    expect(streamObservation(system, 'MARK')).toEqual([{ kind: 'marker-other', frameType: 'system', subtype: 'other' }]);
    expect(streamObservation({ type: 'custom', payload: 'MARK private' }, 'MARK')).toEqual([{ kind: 'marker-other', frameType: 'other', subtype: null }]);
    expect(JSON.stringify(streamObservation(system, 'MARK'))).not.toContain('private');
    expect(streamObservation({ type: 'user', subtype: 'a'.repeat(32), payload: 'MARK' }, 'MARK')).toEqual([{ kind: 'marker-other', frameType: 'user', subtype: 'other' }]);
    expect(streamObservation({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'SendMessage', input: { message: 'MARK' } }] } }, 'MARK')).toEqual([{ kind: 'tool-start', tool: 'SendMessage', id: null, parent: null }]);
    expect(streamObservation({ type: 'assistant', message: { content: [{ type: 'text', text: 'private MARK' }] } }, 'MARK')).toEqual([{ kind: 'marker' }]);
  });
  it('redacts the marker, socket address and long hex or base64 runs before truncation', () => {
    const marker = 'AGENTMON_marker';
    const hex = '0123456789abcdef0123456789abcdef';
    const base64 = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345+/==';
    const text = `Sent ${marker} to uds:/tmp/private.sock token ${hex} and ${base64} ${'x'.repeat(200)}`;
    const excerpt = redactReceipt(text, marker, ['short-secret', '/tmp/private.sock']);
    expect(excerpt).toContain('<marker>');
    expect(excerpt).toContain('<socket>');
    expect(excerpt).not.toContain(marker);
    expect(excerpt).not.toContain('/tmp/private.sock');
    expect(excerpt).not.toContain(hex);
    expect(excerpt).not.toContain(base64);
    expect(excerpt.length).toBeLessThanOrEqual(160);
    expect(redactReceipt('short-secret', marker, ['short-secret'])).toBe('<secret>');
    expect(redactReceipt(`${'!'.repeat(155)}${hex}`, marker)).not.toContain(hex.slice(0, 5));
  });
  it('classifies explicit reported statuses without treating unknown text as delivery', () => {
    expect(classifyReceipt('Not sent: unavailable')).toBe('not-sent');
    expect(classifyReceipt('Not delivered: busy')).toBe('not-delivered');
    expect(classifyReceipt('{"status":"held"}')).toBe('held');
    expect(classifyReceipt('{"status":"sent"}')).toBe('sent');
    expect(classifyReceipt('Message queued for delivery')).toBe('queued');
    expect(classifyReceipt('{"success":false}')).toBe('reported-failure');
    expect(classifyReceipt('{"success":true}')).toBe('reported-success');
    expect(classifyReceipt('Message will be delivered later')).toBe('other');
    expect(classifyReceipt('no known receipt')).toBe('other');
  });
  it('attributes excerpts only to the matching SendMessage tool result', () => {
    const ids = new Set<string>();
    streamObservation({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'send-id', name: 'SendMessage' }] } }, 'MARK', ids, ['secret']);
    const frame = { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'other-id', content: 'Not sent: secret' },
      { type: 'tool_result', tool_use_id: 'send-id', content: [{ type: 'text', text: 'Sent MARK to uds:/tmp/path secret' }] },
    ] } };
    expect(streamObservation(frame, 'MARK', ids, ['secret'], false)).toEqual([
      { kind: 'tool-result', id: 'other-id' },
      { kind: 'sender-result', id: 'send-id', status: 'unknown', success: null, queuedUnread: false, errno: null },
    ]);
  });
  it('uses the structured tool result only when it unambiguously belongs to the send', () => {
    const ids = new Set(['send-id']);
    const frame = { type: 'user', tool_use_result: { success: true }, message: { content: [{ type: 'tool_result', tool_use_id: 'send-id', content: [] }] } };
    expect(streamObservation(frame, 'MARK', ids)).toEqual([{ kind: 'sender-result', id: 'send-id', status: 'reported-success', success: true, queuedUnread: false, errno: null }]);
    const missing = { type: 'user', tool_use_result: { success: true }, message: { content: [{ type: 'tool_result', tool_use_id: 'send-id' }] } };
    expect(streamObservation(missing, 'MARK', new Set(['send-id']))[0].status).toBe('reported-success');
  });
  it('waits for the in-flight turn, then observes a marker within 60 seconds of its end', async () => {
    const target = { events: [{ kind: 'turn-result', at: 10 }, { kind: 'tool-start', at: 100 }] };
    const wait = vi.fn()
      .mockImplementationOnce(async predicate => { target.events.push({ kind: 'turn-result', at: 25_000 }); return predicate(); })
      .mockImplementationOnce(async predicate => { target.events.push({ kind: 'marker', at: 70_000 }); return predicate(); });
    const result = await observeBusy(target, 1, 2, 1000, { wait, now: () => 25_000 });
    expect(result).toEqual({ status: 'marker-observed', turnStatus: 'completed', markerDeadline: 85_000 });
    expect(wait.mock.calls[0][2]).toBe(120_000);
    expect(wait.mock.calls[1][2]).toBe(60_000);
  });
  it('retains markers seen during the turn and distinguishes incomplete observation', async () => {
    const target = { events: [{ kind: 'marker', at: 200 }, { kind: 'turn-result', at: 300 }] };
    const wait = vi.fn(async predicate => Boolean(predicate()));
    expect(await observeBusy(target, 0, 0, 100, { wait, now: () => 301 })).toEqual({ status: 'marker-observed', turnStatus: 'completed', markerDeadline: 60_300 });
    const pending = { events: [], exited: false };
    expect(await observeBusy(pending, 0, 0, 100, { wait: async () => false, now: () => 0 })).toEqual({ status: 'turn-timeout', turnStatus: 'timeout', markerDeadline: 0 });
    const finished = { events: [{ kind: 'turn-result', at: 300 }], exited: false };
    const waitResult = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await observeBusy(finished, 0, 0, 100, { wait: waitResult, now: () => 301 })).toEqual({ status: 'marker-timeout', turnStatus: 'completed', markerDeadline: 60_300 });
  });
  it('records elapsed time from the observed send and excludes markers outside the window', () => {
    expect(receiverSightings([{ kind: 'tool-result', relevant: true, at: 20_000 }, { kind: 'marker', at: 26_500 }, { kind: 'marker', at: 90_000 }], true, 1000, 80_000)).toEqual([
      { kind: 'receiver-marker', frameType: 'assistant', subtype: null, phase: 'after-tool', elapsedFromSendMs: 25_500 },
    ]);
  });
  it('records input frame type, phase and elapsed time without frame contents', () => {
    expect(receiverSightings([{ kind: 'receiver-input', frameType: 'user', subtype: null, at: 1200 }, { kind: 'turn-result', at: 1500 }, { kind: 'marker-other', frameType: 'system', subtype: 'other', at: 2000 }], true, 1000, 3000)).toEqual([
      { kind: 'receiver-input', frameType: 'user', subtype: null, phase: 'pending', elapsedFromSendMs: 200 },
      { kind: 'marker-other', frameType: 'system', subtype: 'other', phase: 'pending', elapsedFromSendMs: 1000 },
    ]);
    expect(receiverSightings([{ kind: 'receiver-input', frameType: 'user', subtype: null, at: 999 }], false, 1000)).toEqual([]);
    expect(receiverSightings([{ kind: 'receiver-input', frameType: 'user', subtype: null, at: 2001 }], false, 1000, 2000)).toEqual([]);
  });
});

// Unix socket binding is unavailable in the restricted sandbox. Set INBOX_SOCKET_TESTS=1 outside it.
describe.skipIf(process.env.INBOX_SOCKET_TESTS !== '1')('socket integration (requires Unix sockets)', () => {
  it('sends the optional auth line and one plain text line, recording the reply', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-test-'));
    const path = join(dir, 'socket');
    let received = '';
    const server = createServer(socket => socket.on('data', data => { received += data; if (received.includes('hello\n')) socket.end('ok\n'); }));
    try {
      await new Promise<void>(resolve => server.listen(path, resolve));
      const sighting = { session_id: 'owned', socket: path, token: 'secret' };
      expect(await sendExternal(sighting, path, 'owned', '', 'hello', true)).toMatchObject({ connection: 'connected', write: 'flushed', replyBytes: 3 });
      expect(received).toBe('{"type":"auth","token":"secret"}\nhello\n');
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
  });
  it('classifies a missing socket without calling it delivered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-test-'));
    try {
      const path = join(dir, 'missing');
      expect(await sendExternal({ session_id: 'owned', socket: path, token: '' }, path, 'owned', '', 'hello', false)).toMatchObject({ connection: 'ENOENT', write: 'not-attempted' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('writes exactly one plain line without auth when requested', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-test-'));
    const path = join(dir, 'socket');
    let received = '';
    const server = createServer(socket => socket.on('data', data => { received += data; socket.end(); }));
    try {
      await new Promise<void>(resolve => server.listen(path, resolve));
      await sendExternal({ session_id: 'owned', socket: path, token: 'secret' }, path, 'owned', '', 'hello', false);
      expect(received).toBe('hello\n');
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir, { recursive: true, force: true }); }
  });
  it('reports a refused connection separately from a missing path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-test-'));
    const path = join(dir, 'stale');
    const child = spawn(process.execPath, [new URL('./fixtures/stale-socket-server.mjs', import.meta.url).pathname, path], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', () => reject(new Error('socket fixture exited before listening')));
        child.stdout.once('data', () => resolve());
      });
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill('SIGKILL');
      await exited;
      expect(lstatSync(path).isSocket()).toBe(true);
      expect(await sendExternal({ session_id: 'owned', socket: path, token: '' }, path, 'owned', '', 'hello', false)).toMatchObject({ connection: 'ECONNREFUSED', write: 'not-attempted' });
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); }
  });
});
