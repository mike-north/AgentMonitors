/** Sender guard and launch contracts reject unconstrained live probes before any host process starts. */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { launchProfile, launchArguments, verifyInventory, guardedCall, handoffSighting, verifyGonePath, canonicalSocket, authorizeTarget, sessionEnvironment, parseReceipt, validateTrial, summarize, sendLine, sendExternal, createCleanup, createProjects, terminateSession, streamObservation, receiverSightings, observeBusy, categoricalFrame, writeHealth } from './claude-inbox.mjs';

/** Fixtures remain inside this worktree and are removed even when an assertion fails. */
function withWorkspace(run: (path: string) => void) {
  const root = mkdtempSync(join(import.meta.dirname, '.guard-'));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

describe('sender guard and launch confinement', () => {
  it('drives a gone peer through fake hosts and refuses a mismatched target before sending', () => withWorkspace(root => {
    const executable = join(root, 'claude');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const output = join(root, 'sightings.jsonl');
    const sent = join(root, 'sent');
    const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: sent };
    const script = new URL('./claude-inbox.mjs', import.meta.url).pathname;
    const rejected = spawnSync(process.execPath, [script, 'peer-gone', output], { env: { ...env, FAKE_FOREIGN: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(rejected.status).toBe(1);
    expect(existsSync(sent)).toBe(false);
    const extra = spawnSync(process.execPath, [script, 'peer-gone', output], { env: { ...env, FAKE_EXTRA: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(extra.status).toBe(1);
    expect(extra.stderr).toContain('Target stream trace:');
    expect(extra.stderr).toContain('"subtype":"init"');
    expect(existsSync(sent)).toBe(false);
    expect(existsSync(output)).toBe(false);
    const result = spawnSync(process.execPath, [script, 'peer-gone', output], { env, encoding: 'utf8', timeout: 10000 });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(existsSync(sent)).toBe(true);
    const trial = JSON.parse(readFileSync(output, 'utf8'));
    expect(trial).toMatchObject({ scenario: 'peer-gone', version: '2.1.333', model: 'haiku', guard: { allowedCalls: 1 }, socket: null, events: [{ kind: 'sender-result', status: 'reported-failure', success: false, queuedUnread: false, errno: 'ENOENT' }] });
    expect(trial.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(trial.config.target.inventory).toEqual([]);
    expect(trial.config.sender.inventory).toEqual(['SendMessage']);
    expect(trial.config.deny).toEqual(['ListAgents']);
  }));
  it('pins actual tool inventories and disables team inheritance per role', () => {
    expect(launchProfile('peer-idle', 'target').tools).toEqual([]);
    expect(launchProfile('external-held', 'target').tools).toEqual([]);
    expect(launchProfile('peer-gone', 'target').tools).toEqual([]);
    expect(launchProfile('peer-busy', 'target')).toMatchObject({ tools: ['Bash'], allowed: ['Bash(sleep 20)'] });
    expect(launchProfile('peer-subagent', 'target')).toMatchObject({ tools: ['Task', 'Bash'], allowed: ['Bash(sleep 20)'] });
    expect(verifyInventory(['Task', 'Bash'], ['Task', 'Bash'], ['Task', 'Bash'])).toEqual(['Bash', 'Task']);
    expect(launchProfile('peer-idle', 'sender').tools).toEqual(['SendMessage']);
    expect(sessionEnvironment({ CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', KEEP: 'yes' })).toEqual({ KEEP: 'yes' });
    expect(() => verifyInventory(['SendMessage', 'Bash'], ['SendMessage'], ['SendMessage'])).toThrow();
    expect(() => verifyInventory([], ['SendMessage'], ['SendMessage'])).toThrow();
    expect(verifyInventory(['SendMessage'], ['SendMessage'], ['SendMessage'])).toEqual(['SendMessage']);
  });
  it('refuses an unguarded gone send when the destination, call count, or result is wrong', () => withWorkspace(root => {
    const executable = join(root, 'claude');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const output = join(root, 'sightings.jsonl');
    const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: join(root, 'sent') };
    const script = new URL('./claude-inbox.mjs', import.meta.url).pathname;
    for (const flag of ['FAKE_NO_GUARD', 'FAKE_WRONG', 'FAKE_REPEAT', 'FAKE_MISMATCH']) {
      const result = spawnSync(process.execPath, [script, 'peer-gone', output], { env: { ...env, [flag]: '1' }, encoding: 'utf8', timeout: 10000 });
      expect(result.status).toBe(1);
      expect(existsSync(output)).toBe(false);
      expect(existsSync(join(root, 'sent'))).toBe(false);
    }
  }), 15000);
  it('still refuses a live peer send when the guard did not run', () => withWorkspace(root => {
    const executable = join(root, 'claude'), output = join(root, 'sightings');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-idle', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: join(root, 'sent'), FAKE_NO_GUARD: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('SendMessage guard not observed');
    expect(existsSync(join(root, 'sent'))).toBe(false);
    expect(existsSync(output)).toBe(false);
  }));
  it('records the denied self-check when the hook is skipped and permission is not preapproved', () => withWorkspace(root => {
    const executable = join(root, 'claude'), output = join(root, 'sightings'), sent = join(root, 'sent');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-unguarded', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: sent, FAKE_SKIP_HOOK: '1', FAKE_SELF_CHECK: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(existsSync(sent)).toBe(false);
    expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({ scenario: 'peer-unguarded', guard: { selfCheck: 'denied' } });
  }));
  it('refuses to append when the target stream fails during idle observation', () => withWorkspace(root => {
    const executable = join(root, 'claude'), output = join(root, 'sightings');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-unguarded', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: join(root, 'sent'), FAKE_BAD_STREAM: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Session stream failed');
    expect(existsSync(output)).toBe(false);
  }));
  it('records a correlated permission denial even when no tool-result frame is emitted', () => withWorkspace(root => {
    const executable = join(root, 'claude'), output = join(root, 'sightings');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-unguarded', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: join(root, 'sent'), FAKE_SELF_CHECK: '1', FAKE_DENIAL_ONLY: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({ scenario: 'peer-unguarded', guard: { selfCheck: 'denied' }, events: [] });
  }));
  it('treats a structured generic failure with a matched permission denial as denied', () => withWorkspace(root => {
    const executable = join(root, 'claude'), output = join(root, 'sightings');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-unguarded', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: join(root, 'sent'), FAKE_SELF_CHECK: '1', FAKE_STRUCTURED_DENIAL: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({ guard: { selfCheck: 'denied', matchedDenial: true }, events: [{ kind: 'sender-result', status: 'reported-failure', success: false, errno: null }] });
  }));
  it('preserves a denial and a positive transport result as conflicting', () => withWorkspace(root => {
    const executable = join(root, 'claude'), output = join(root, 'sightings');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-unguarded', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: join(root, 'sent'), FAKE_SELF_CHECK: '1', FAKE_CONFLICT: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({ guard: { selfCheck: 'conflict', matchedDenial: true } });
  }));
  it('records execution if the self-check host bypasses a denied guard', () => withWorkspace(root => {
    const executable = join(root, 'claude'), output = join(root, 'sightings'), sent = join(root, 'sent');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-unguarded', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: sent, FAKE_BYPASS: '1', FAKE_SELF_CHECK: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(existsSync(sent)).toBe(true);
    expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({ scenario: 'peer-unguarded', guard: { selfCheck: 'executed' } });
  }));
  it('refuses mismatched guard identity despite a matching stream call and result', () => withWorkspace(root => {
    const executable = join(root, 'claude'), output = join(root, 'sightings');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-gone', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: join(root, 'sent'), FAKE_GUARD_ID: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('SendMessage guard correlation failed');
    expect(existsSync(join(root, 'sent'))).toBe(true);
    expect(existsSync(output)).toBe(false);
  }));
  it('reports only target categories and guard decisions when the subagent barrier fails', () => withWorkspace(root => {
    const executable = join(root, 'claude'), output = join(root, 'sightings');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-subagent', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: join(root, 'sent'), FAKE_BARRIER: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Target barrier not observed');
    expect(result.stderr).toContain('"guardDecisions":[{"tool":"Task","decision":"allow","health":"not-applicable"}]');
    expect(result.stderr).toContain('"tools":["Task"]');
    expect(result.stderr).not.toContain('private-marker');
    expect(result.stderr).not.toContain(root);
    expect(existsSync(output)).toBe(false);
  }));
  it('tracks an Agent request under the Task init inventory through its child and result', () => withWorkspace(root => {
    const executable = join(root, 'claude'), output = join(root, 'sightings');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-subagent', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: join(root, 'sent'), FAKE_ALIAS: '1' }, encoding: 'utf8', timeout: 10000 });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const trial = JSON.parse(readFileSync(output, 'utf8'));
    expect(trial.config.target).toMatchObject({ inventory: ['Bash', 'Task'], observedToolNames: ['Agent', 'Bash'] });
    expect(trial.events).toContainEqual({ kind: 'barrier', tool: 'Agent', requestObserved: true, resultPendingAtSend: true, childRequestObserved: true });
  }));
  it('passes the actual tool inventory and disables session persistence for every role', () => {
    for (const [scenario, role, tools] of [['peer-idle', 'target', ''], ['peer-busy', 'target', 'Bash'], ['peer-subagent', 'target', 'Task,Bash'], ['peer-idle', 'sender', 'SendMessage']]) {
      const args = launchArguments(scenario, role, 'session');
      expect(args[args.indexOf('--tools') + 1]).toBe(tools);
      expect(args).toContain('--no-session-persistence');
      if (scenario === 'peer-subagent' && role === 'target') expect(JSON.parse(args[args.indexOf('--agents') + 1])['inbox-sleeper'].tools).toEqual(['Bash']);
    }
  });
  it('allows one exact peer destination and denies wrong, repeated and unrelated calls', () => withWorkspace(root => {
    const target = 'uds:/tmp/owned';
    const counter = join(root, 'once'), message = 'Reply with MARK';
    expect(guardedCall({ tool_name: 'SendMessage', tool_use_id: 'send', tool_input: { to: 'uds:/tmp/foreign', message } }, { target, counter, message })).toBe('deny');
    expect(guardedCall({ tool_name: 'SendMessage', tool_use_id: 'send', tool_input: { to: target, message: 'other' } }, { target, counter, message })).toBe('deny');
    expect(guardedCall({ tool_name: 'SendMessage', tool_use_id: 'send', tool_input: { to: target, message, type: 'broadcast' } }, { target, counter, message })).toBe('deny');
    expect(guardedCall({ tool_name: 'Bash', tool_input: {} }, { target, counter, message })).toBe('deny');
    expect(existsSync(counter)).toBe(false);
    expect(guardedCall({ tool_name: 'SendMessage', tool_use_id: 'send', tool_input: { to: target, message } }, { target, counter, message })).toBe('allow');
    expect(guardedCall({ tool_name: 'SendMessage', tool_use_id: 'send', tool_input: { to: target, message } }, { target, counter, message })).toBe('deny');
  }));
  it('refuses unowned hook destinations and mismatched session ids without writing credentials', () => withWorkspace(root => {
    const output = join(root, 'session-start.json');
    const marker = { nonce: 'nonce', sessionId: 'owned' };
    expect(() => handoffSighting(root, 'owned', 'nonce', { session_id: 'owned' }, { CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/owned', CLAUDE_CODE_MESSAGING_TOKEN: 'secret' })).toThrow();
    expect(existsSync(output)).toBe(false);
    writeFileSync(join(root, '.inbox-probe-owner.json'), JSON.stringify(marker));
    expect(() => handoffSighting(root, 'owned', 'nonce', { session_id: 'foreign' }, { CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/owned', CLAUDE_CODE_MESSAGING_TOKEN: 'secret' })).toThrow();
    expect(existsSync(output)).toBe(false);
    handoffSighting(root, 'owned', 'nonce', { session_id: 'owned' }, { CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/owned', CLAUDE_CODE_MESSAGING_TOKEN: 'secret' });
    expect(JSON.parse(readFileSync(output, 'utf8')).session_id).toBe('owned');
  }));
  it('direct hook invocation cannot write to a foreign directory or for another session', () => withWorkspace(root => {
    const script = new URL('./claude-inbox.mjs', import.meta.url).pathname;
    const env = { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/owned', CLAUDE_CODE_MESSAGING_TOKEN: 'secret' };
    const invoke = () => spawnSync(process.execPath, [script, 'hook', root, 'owned', 'nonce'], { input: JSON.stringify({ session_id: 'foreign' }), env, encoding: 'utf8' });
    expect(invoke().status).toBe(1);
    expect(existsSync(join(root, 'session-start.json'))).toBe(false);
    writeFileSync(join(root, '.inbox-probe-owner.json'), JSON.stringify({ sessionId: 'owned', nonce: 'nonce' }));
    expect(invoke().status).toBe(1);
    expect(existsSync(join(root, 'session-start.json'))).toBe(false);
  }));
  it('the PreToolUse entry point denies wrong, repeated and other tool calls', () => withWorkspace(root => {
    const script = new URL('./claude-inbox.mjs', import.meta.url).pathname;
    writeFileSync(join(root, '.inbox-probe-owner.json'), JSON.stringify({ sessionId: 'owned', nonce: 'nonce' }));
    const healthPath = join(root, 'health');
    writeHealth(healthPath, 'ok');
    writeFileSync(join(root, '.inbox-probe-guard.json'), JSON.stringify({ role: 'sender', target: 'uds:/tmp/owned', message: 'Reply MARK', healthPath }));
    const invoke = (tool_name, tool_input, extra = {}) => {
      const result = spawnSync(process.execPath, [script, 'guard', root, 'owned', 'nonce'], { input: JSON.stringify({ session_id: 'owned', tool_use_id: 'send', tool_name, tool_input, ...extra }), encoding: 'utf8' });
      return JSON.parse(result.stdout).hookSpecificOutput.permissionDecision;
    };
    expect(invoke('SendMessage', { to: 'uds:/tmp/foreign', message: 'Reply MARK' })).toBe('deny');
    expect(invoke('Bash', { command: 'sleep 20' })).toBe('deny');
    expect(invoke('SendMessage', { to: 'uds:/tmp/owned', message: 'Reply MARK' })).toBe('allow');
    expect(invoke('SendMessage', { to: 'uds:/tmp/owned', message: 'Reply MARK' })).toBe('deny');
    writeFileSync(join(root, '.inbox-probe-guard.json'), JSON.stringify({ role: 'subagent-target' }));
    expect(invoke('Task', { subagent_type: 'inbox-sleeper' })).toBe('allow');
    expect(invoke('Agent', { subagent_type: 'inbox-sleeper' })).toBe('allow');
    expect(invoke('Agent', { subagent_type: 'other' })).toBe('deny');
    expect(invoke('Task', { subagent_type: 'other' })).toBe('deny');
    expect(invoke('Bash', { command: 'sleep 20' }, { parent_tool_use_id: 'child' })).toBe('allow');
    expect(invoke('Bash', { command: 'sleep 20 --extra' }, { parent_tool_use_id: 'child' })).toBe('deny');
    expect(invoke('Bash', { command: 'sleep 20' }, { session_id: 'child-session' })).toBe('deny');
    const decisions = readFileSync(join(root, '.inbox-probe-decisions.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(decisions).toEqual([{ tool: 'SendMessage', decision: 'deny', health: 'ok' }, { tool: 'Bash', decision: 'deny', health: 'ok' }, { tool: 'SendMessage', decision: 'allow', health: 'ok' }, { tool: 'SendMessage', decision: 'deny', health: 'ok' }, { tool: 'Task', decision: 'allow', health: 'not-applicable' }, { tool: 'Agent', decision: 'allow', health: 'not-applicable' }, { tool: 'Agent', decision: 'deny', health: 'not-applicable' }, { tool: 'Task', decision: 'deny', health: 'not-applicable' }, { tool: 'Bash', decision: 'allow', health: 'not-applicable' }, { tool: 'Bash', decision: 'deny', health: 'not-applicable' }, { tool: 'Bash', decision: 'deny', health: 'not-applicable' }]);
  }));
  it('retains only categorical stream metadata even when fields contain secrets', () => {
    const frame = { type: 'assistant', subtype: '/private/secret', parent_tool_use_id: 'private-id', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'secret' } }, { type: 'tool_use', name: 'token-secret' }, { type: 'tool_result', is_error: true, content: 'secret' }] }, permission_denials: [{ tool_name: 'Task', tool_input: 'secret' }, { tool_name: 'private-secret' }] };
    const trace = categoricalFrame(frame);
    expect(trace).toEqual({ type: 'assistant', subtype: 'other', parentToolUseIdPresent: true, tools: ['Bash', 'other'], toolResultErrors: [true], permissionDenials: ['Task', 'other'] });
    expect(JSON.stringify(trace)).not.toContain('secret');
    expect(categoricalFrame({ type: 'system', subtype: 'init' })).toMatchObject({ type: 'system', subtype: 'init', parentToolUseIdPresent: false });
    expect(categoricalFrame({ type: 'system', subtype: 'init', tools: ['Task', 'Bash', 'private-secret'] }).tools).toEqual(['Task', 'Bash', 'other']);
  });
  it('canonicalizes directory aliases and rejects an occupied gone path', () => withWorkspace(root => {
    const alias = join(root, 'alias');
    symlinkSync(root, alias);
    expect(canonicalSocket(join(alias, 'sock'))).toBe(canonicalSocket(join(root, 'sock')));
    const connect = vi.fn();
    expect(() => authorizeTarget({ socket: join(root, 'sock'), session_id: 'owned' }, join(root, 'sock'), 'owned', join(alias, 'sock'), connect)).toThrow();
    expect(connect).not.toHaveBeenCalled();
    const path = join(root, 'sock');
    expect(verifyGonePath(path)).toBeUndefined();
    writeFileSync(path, 'occupied');
    expect(() => verifyGonePath(path)).toThrow();
  }));
  it('retains structured queue and failure facts without retaining receipt text', () => {
    expect(parseReceipt('{"success":false,"message":"Failed to send ENOENT /private/work/p.json token\\nsecret"}', false)).toEqual({ status: 'reported-failure', success: false, queuedUnread: false, errno: 'ENOENT' });
    expect(parseReceipt('{"success":true,"message":"in that session\'s inbox, not yet read"}', false)).toEqual({ status: 'reported-success', success: true, queuedUnread: true, errno: null });
    expect(parseReceipt('{"success":true,"message":"Delivered? No, unavailable"}', true).status).toBe('reported-failure');
    expect(parseReceipt('{"status":"held"}', false).status).toBe('held');
  });
  it('correlates receipts and tool completion while separating inbound from result echoes', () => {
    const ids = new Set();
    expect(streamObservation({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 's', name: 'SendMessage' }] } }, 'MARK', ids)).toEqual([{ kind: 'tool-start', tool: 'SendMessage', id: 's', parent: null }]);
    expect(streamObservation({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 's', is_error: true, content: '{"success":false,"message":"ENOENT"}' }] } }, 'MARK', ids)).toEqual([{ kind: 'sender-result', id: 's', status: 'reported-failure', success: false, queuedUnread: false, errno: 'ENOENT' }]);
    expect(streamObservation({ type: 'result', subtype: 'success', is_error: false, result: 'MARK' }, 'MARK')).toContainEqual({ kind: 'marker-other', frameType: 'result', subtype: 'success' });
    expect(receiverSightings([{ kind: 'marker', at: 1 }], false, undefined, 10)).toEqual([]);
  });
  it('does not treat an errored turn as a completed observation barrier', async () => {
    const target = { events: [{ kind: 'turn-result', isError: true, at: 10 }] };
    expect(await observeBusy(target, 0, 0, 1, { wait: async predicate => Boolean(predicate()), now: () => 10 })).toEqual({ status: 'turn-error', turnStatus: 'error', markerDeadline: 10 });
  });
  it('rejects unknown sighting fields and non-version host labels', () => {
    const trial = { scenario: 'peer-idle', auth: false, version: '2.1.333', model: 'haiku', platform: 'darwin', sourceSha256: 'a'.repeat(64), tokenPresent: false, tokenLength: 0, events: [], socket: null, config: { target: { tools: [], allowed: [], inventory: [], permissionMode: 'default', inbound: 'accept' }, sender: null, deny: ['ListAgents'], noSessionPersistence: true, strictMcpConfig: true, projectSettingsOnly: true, teamEnvRemoved: true }, guard: null, observation: null };
    expect(validateTrial(trial)).toEqual(trial);
    expect(() => validateTrial({ ...trial, secret: '/private/work/p.json' })).toThrow();
    expect(() => validateTrial({ ...trial, version: '2.1.333 secret' })).toThrow();
    expect(() => validateTrial({ ...trial, events: [{ kind: 'private', value: 'secret' }] })).toThrow();
    const failure = { ...trial, guard: { allowedCalls: 1 }, events: [{ kind: 'sender-result', status: 'reported-failure', success: false, queuedUnread: false, errno: 'ENOENT' }] };
    expect(summarize([failure], '2.1.333').trials[0]).toMatchObject({ outcome: 'no-receiver-evidence', receipt: { status: 'reported-failure', success: false, queuedUnread: false, errno: 'ENOENT' } });
    expect(() => summarize([{ ...trial, private: 'secret' }], '2.1.333')).toThrow();
  });
  it('separates connect timeout, flushed write and peer close without sockets', async () => {
    vi.useFakeTimers();
    try {
      const silent = Object.assign(new EventEmitter(), { write: vi.fn(), destroy: vi.fn() });
      const pending = sendLine('/synthetic', 'hello', '', false, { connector: () => silent, connectMs: 100, observationMs: 100 });
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).toEqual({ connection: 'connect-timeout', write: 'not-attempted', termination: 'connect-timeout', replyBytes: 0 });
      const active = Object.assign(new EventEmitter(), { write: vi.fn((_line, done) => { done(); return true; }), destroy: vi.fn() });
      const completed = sendLine('/synthetic', 'hello', '', false, { connector: () => active, connectMs: 100, observationMs: 100 });
      active.emit('connect');
      active.emit('data', Buffer.from('ok'));
      active.emit('close');
      expect(await completed).toEqual({ connection: 'connected', write: 'flushed', termination: 'peer-closed', replyBytes: 2 });
      expect(active.write).toHaveBeenCalledExactlyOnceWith('hello\n', expect.any(Function));
      expect(() => sendLine('/synthetic', 'hello', '', true, { connector: () => active })).toThrow();
    } finally { vi.useRealTimers(); }
  });
  it('refuses authenticated external delivery before connecting when no token was observed', () => {
    expect(() => sendExternal({ session_id: 'owned', socket: '/tmp/owned.sock', token: '' }, '/tmp/owned.sock', 'owned', '', 'hello', true)).toThrow('Authentication token unavailable');
  });
  it('cleans every registered resource once even when removal fails', async () => {
    const stopped: string[] = [], removed: string[] = [];
    const cleanup = createCleanup({ stop: async child => { stopped.push(child.name); }, remove: async dir => { removed.push(dir); if (dir === 'first') throw new Error('failed'); } });
    cleanup.addDirectory('first');
    cleanup.addDirectory('second');
    cleanup.addSession({ name: 'target' });
    await expect(cleanup.run()).rejects.toThrow('Cleanup incomplete');
    await expect(cleanup.run()).rejects.toThrow('Cleanup incomplete');
    expect(stopped).toEqual(['target']);
    expect(removed).toEqual(['first', 'second']);
  });
  it('owns the first project when creation of the second fails', async () => {
    const removed = [];
    const cleanup = createCleanup({ remove: async dir => { removed.push(dir); } });
    let calls = 0;
    expect(() => createProjects(cleanup, () => { if (++calls === 2) throw new Error('setup'); return 'first'; })).toThrow('setup');
    await cleanup.run();
    expect(removed).toEqual(['first']);
  });
  it('removes credential handoffs even when project directories are retained', async () => {
    const root = mkdtempSync(join(import.meta.dirname, '.guard-'));
    try {
    const handoff = join(root, 'session-start.json');
    writeFileSync(handoff, 'secret');
    const cleanup = createCleanup({ remove: async () => {} });
    cleanup.addSecret(handoff);
    await cleanup.run();
      expect(existsSync(handoff)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('escalates a stubborn child and requires confirmed exit', async () => {
    const session = { child: { pid: 123 }, exited: false };
    const signals: string[] = [];
    const kill = (_pid, signal) => { signals.push(signal); if (signal === 'SIGKILL') session.exited = true; if (signal === 0 && session.exited) throw Object.assign(new Error(), { code: 'ESRCH' }); };
    const wait = async predicate => Boolean(predicate());
    await terminateSession(session, { kill, wait });
    expect(signals).toEqual(['SIGTERM', 'SIGKILL', 0]);
    await expect(terminateSession({ child: { pid: 123 }, exited: false }, { kill: () => {}, wait })).rejects.toThrow('Session exit not confirmed');
  });
  it('cleans a started child and both projects after interruption', async () => {
    const root = mkdtempSync(join(import.meta.dirname, '.guard-'));
    try {
      const executable = join(root, 'claude'), ready = join(root, 'ready');
      copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
      chmodSync(executable, 0o700);
      const child = spawn(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-idle', join(root, 'out')], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_READY: ready, FAKE_WAIT: '1' }, stdio: 'ignore' });
      const exited = new Promise(resolve => child.on('exit', resolve));
      for (let n = 0; n < 100 && !existsSync(ready); n++) await new Promise(resolve => setTimeout(resolve, 20));
      expect(existsSync(ready)).toBe(true);
      child.kill('SIGTERM');
      await exited;
      expect(existsSync(join(root, 'out'))).toBe(false);
      expect((await import('node:fs')).readdirSync(root).filter(name => name.startsWith('agentmon-inbox-'))).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 10000);
});

// This exercises the real orchestrator and a fake host with a private local listener.
describe.skipIf(process.env.INBOX_SOCKET_TESTS !== '1')('fake host and socket orchestration', () => {
  it('records a flushed plain line without inferring receiver delivery', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ip-'));
    const executable = join(root, 'claude'), socket = join(root, 'socket'), output = join(root, 'sightings');
    copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
    chmodSync(executable, 0o700);
    let received = '';
    const server = createServer(peer => peer.on('data', data => { received += data; peer.end(); }));
    try {
      await new Promise<void>(resolve => server.listen(socket, resolve));
      const child = spawn(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'external-idle', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SOCKET: socket }, stdio: ['ignore', 'ignore', 'pipe'] });
      let error = '';
      child.stderr.on('data', chunk => { error += chunk; });
      const exit = await new Promise<number | null>(resolve => child.on('exit', resolve));
      expect({ exit, error }).toEqual({ exit: 0, error: '' });
      expect(received).toMatch(/^Reply with exactly AGENTMON_[a-f0-9]+ and use no tools\.\n$/);
      expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({ scenario: 'external-idle', socket: { connection: 'connected', write: 'flushed', termination: 'peer-closed', replyBytes: 0 }, events: [] });
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }); }
  }, 40000);
});
