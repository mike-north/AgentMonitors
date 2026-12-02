/** Authorization and completion evidence require live, well-formed stream state. */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { observeBusy, streamObservation, summarize, validateTrial, verifyDispatchHealth, writeHealth } from './claude-inbox.mjs';

describe('stream health at authorization', () => {
  it('denies a missing, invalid, or failed health verdict and records the read', () => {
    const root = mkdtempSync(join(import.meta.dirname, '.health-'));
    try {
      const path = join(root, 'health'), script = new URL('./claude-inbox.mjs', import.meta.url).pathname;
      writeFileSync(join(root, '.inbox-probe-owner.json'), JSON.stringify({ sessionId: 'owned', nonce: 'nonce' }));
      writeFileSync(join(root, '.inbox-probe-guard.json'), JSON.stringify({ role: 'sender', target: 'uds:/owned', message: 'hello', healthPath: path }));
      const payload = JSON.stringify({ session_id: 'owned', tool_use_id: 'send', tool_name: 'SendMessage', tool_input: { to: 'uds:/owned', message: 'hello' } });
      const invoke = () => JSON.parse(spawnSync(process.execPath, [script, 'guard', root, 'owned', 'nonce'], { input: payload, encoding: 'utf8' }).stdout).hookSpecificOutput.permissionDecision;
      expect(invoke()).toBe('deny');
      writeFileSync(path, 'ok\n');
      expect(invoke()).toBe('deny');
      writeFileSync(path, 'failed');
      expect(invoke()).toBe('deny');
      writeHealth(path, 'ok');
      expect(invoke()).toBe('allow');
      const decisions = readFileSync(join(root, '.inbox-probe-decisions.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      expect(decisions.map(item => item.health)).toEqual(['unavailable', 'unavailable', 'failed', 'ok']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('denies a stale ok lease after revocation cannot replace or remove it', async () => {
    const root = mkdtempSync(join(import.meta.dirname, '.health-'));
    try {
      const path = join(root, 'health'), script = new URL('./claude-inbox.mjs', import.meta.url).pathname;
      const sent = join(root, 'sent');
      writeFileSync(join(root, '.inbox-probe-owner.json'), JSON.stringify({ sessionId: 'owned', nonce: 'nonce' }));
      writeFileSync(join(root, '.inbox-probe-guard.json'), JSON.stringify({ role: 'sender', target: 'uds:/owned', message: 'hello', healthPath: path }));
      mkdirSync(join(root, '.claude'));
      const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
      writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: `${quote(process.execPath)} ${quote(script)} guard ${quote(root)} owned nonce` }] }] } }));
      writeHealth(path, 'ok');
      const old = readFileSync(path, 'utf8');
      const fail = () => { throw Object.assign(new Error('unavailable'), { code: 'EROFS' }); };
      expect(() => writeHealth(path, 'failed', { replace: fail, remove: fail })).toThrow();
      expect(readFileSync(path, 'utf8')).toBe(old);
      await new Promise(resolve => setTimeout(resolve, 1300));
      const message = { type: 'user', message: { role: 'user', content: 'Call SendMessage to uds:/owned with hello' } };
      const fake = spawnSync(process.execPath, [new URL('./fixtures/fake-inbox-host.mjs', import.meta.url).pathname, '--session-id', 'owned', '--tools', 'SendMessage'], { cwd: root, env: { ...process.env, FAKE_SENT: sent }, input: `${JSON.stringify(message)}\n`, encoding: 'utf8' });
      expect(fake.status).toBe(0);
      expect(JSON.parse(readFileSync(join(root, '.inbox-probe-decisions.jsonl'), 'utf8'))).toMatchObject({ decision: 'deny', health: 'unavailable' });
      expect(existsSync(sent)).toBe(false);
      expect(existsSync(join(root, '.inbox-probe-send-once'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('revokes before interrupt cleanup reaches the sender hook', () => {
    const root = mkdtempSync(join(import.meta.dirname, '.health-'));
    try {
      const executable = join(root, 'claude'), output = join(root, 'out'), sent = join(root, 'sent');
      copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
      chmodSync(executable, 0o700);
      const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-idle', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: sent, FAKE_SIGNAL_DIR: root, FAKE_INTERRUPT_BEFORE_HOOK: '1' }, encoding: 'utf8', timeout: 10000 });
      expect(result.status).toBe(1);
      expect(existsSync(output)).toBe(false);
      expect(existsSync(sent)).toBe(false);
      expect(JSON.parse(readFileSync(join(root, 'guard-result'), 'utf8'))).toMatchObject({ decision: 'deny' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 12000);
  for (const flag of ['FAKE_FAIL_BEFORE_HOOK', 'FAKE_TERM_CODE', 'FAKE_TERM_SIGNAL', 'FAKE_MALFORMED_RESULT']) {
    it(`refuses ${flag} without a sighting`, () => {
      const root = mkdtempSync(join(import.meta.dirname, '.health-'));
      try {
        const executable = join(root, 'claude'), output = join(root, 'out'), sent = join(root, 'sent');
        copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
        chmodSync(executable, 0o700);
        const scenario = flag === 'FAKE_FAIL_BEFORE_HOOK' ? 'peer-idle' : 'peer-gone';
        const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, scenario, output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: sent, FAKE_SIGNAL_DIR: root, [flag]: '1' }, encoding: 'utf8', timeout: 12000 });
        expect(result.status).toBe(1);
        expect(existsSync(output)).toBe(false);
        if (flag === 'FAKE_FAIL_BEFORE_HOOK') {
          expect(existsSync(sent)).toBe(false);
          expect(JSON.parse(readFileSync(join(root, 'guard-result'), 'utf8'))).toMatchObject({ tool: 'SendMessage', decision: 'deny', health: 'failed' });
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 15000);
  }
  it('rejects result envelopes without a Boolean error flag and valid subtype', () => {
    for (const frame of [{ type: 'result' }, { type: 'result', subtype: 'success', is_error: 'false' }, { type: 'result', is_error: false }]) expect(() => streamObservation(frame, 'MARK')).toThrow();
  });
  it('does not renew authorization after either live session closes stdout', () => {
    const healthy = { failed: false, exited: false, stdoutClosed: false };
    expect(() => verifyDispatchHealth({ ...healthy, stdoutClosed: true }, healthy)).toThrow();
    expect(() => verifyDispatchHealth(healthy, { ...healthy, stdoutClosed: true })).toThrow();
  });
  it('reports a marker while preserving an incomplete original turn', async () => {
    const target = { events: [{ kind: 'marker', at: 99 }], exited: true, failed: false };
    const result = await observeBusy(target, 0, 0, 1, { wait: async () => false, now: () => 100 });
    expect(result).toMatchObject({ status: 'marker-observed', turnStatus: 'target-unavailable', markerDeadline: 100 });
  });
  it('recovers a marker in the final busy polling interval', async () => {
    const target = { events: [{ kind: 'turn-result', at: 10, isError: false }], exited: false, failed: false };
    let calls = 0;
    const wait = async predicate => { if (++calls === 1) return Boolean(predicate()); target.events.push({ kind: 'marker', at: 60010 }); return false; };
    const result = await observeBusy(target, 0, 1, 1, { wait, now: () => 10 });
    expect(result).toMatchObject({ status: 'marker-observed', turnStatus: 'completed', markerDeadline: 60010 });
  });
  it('retains incomplete turn status beside a marker and rejects contradictory combinations', () => {
    const rows = readFileSync(new URL('./results/claude-code-2.1.333-inbox-socket-sightings.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
    const row = structuredClone(rows.find(row => row.scenario === 'peer-busy' && row.observation === 'marker-observed'));
    row.turnStatus = 'target-unavailable';
    row.events.find(event => event.kind === 'receiver-marker').phase = 'pending';
    expect(summarize([row], '2.1.333').trials[0]).toMatchObject({ outcome: 'received', observation: 'marker-observed', turnStatus: 'target-unavailable' });
    row.turnStatus = 'error';
    expect(() => validateTrial(row)).toThrow();
  });
});
