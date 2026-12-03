/** Lifecycle outcomes must reflect stream health and one shared observation cutoff. */
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { observeBusy, observeIdle, receiverSightings, sendLine, terminateSession, verifyDispatchHealth } from './claude-inbox.mjs';

describe('stream lifecycle', () => {
  it('retains a qualifying marker after a clean exit but not after a failure', async () => {
    const target = { events: [{ kind: 'marker', at: 99 }], exited: true, failed: false };
    expect(await observeIdle(target, 0, 1, { wait: async predicate => Boolean(predicate()), cutoff: 100 })).toBe('marker-observed');
    expect(await observeIdle({ ...target, failed: true }, 0, 1, { wait: async predicate => Boolean(predicate()), cutoff: 100 })).toBe('target-unavailable');
  });
  it('drains a normally exited target before deciding whether its buffered marker arrived', async () => {
    let finish;
    const target = { events: [], exited: true, failed: false, stdoutDone: new Promise(resolve => { finish = resolve; }) };
    const result = observeIdle(target, 0, 1, { wait: async () => false, cutoff: 100 });
    await Promise.resolve();
    target.events.push({ kind: 'marker', at: 99 });
    finish();
    expect(await result).toBe('marker-observed');
  });
  it('retains buffered busy markers when a normal exit precedes stdout completion', async () => {
    let finish;
    const target = { events: [], exited: true, failed: false, stdoutDone: new Promise(resolve => { finish = resolve; }) };
    const observation = observeBusy(target, 0, 0, 1, { wait: async () => false, now: () => 100 });
    let settled = false;
    void observation.then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    target.events.push({ kind: 'marker', at: 99 });
    finish();
    const result = await observation;
    expect(result.status).toBe('marker-observed');
    expect(result.turnStatus).toBe('target-unavailable');
    expect(receiverSightings(target.events, true, 1, result.markerDeadline)).toHaveLength(1);
  });
  it('uses one cutoff even when the final polling interval crosses it', async () => {
    const target = { events: [], exited: false, failed: false };
    const wait = async () => { target.events.push({ kind: 'marker', at: 99 }); return false; };
    expect(await observeIdle(target, 0, 1, { wait, cutoff: 100 })).toBe('marker-observed');
    expect(receiverSightings(target.events, false, 1, 100)).toHaveLength(1);
    target.events = [{ kind: 'marker', at: 101 }];
    expect(await observeIdle(target, 0, 1, { wait: async predicate => Boolean(predicate()), cutoff: 100 })).toBe('idle-timeout');
    expect(receiverSightings(target.events, false, 1, 100)).toEqual([]);
  });
  it('rechecks target health after connecting and before an external write', async () => {
    const target = { failed: false, exited: false };
    const socket = Object.assign(new EventEmitter(), { write: () => { throw new Error('write reached'); }, destroy: () => {} });
    const result = sendLine('/fake', 'hello', '', false, { connector: () => socket, beforeWrite: () => verifyDispatchHealth(target) });
    target.failed = true;
    socket.emit('connect');
    await expect(result).rejects.toThrow('Session unavailable before dispatch');
  });
  it('refuses unhealthy sessions, allowing only the deliberately stopped gone target', () => {
    expect(() => verifyDispatchHealth({ failed: false, exited: true }, { failed: false, exited: false })).toThrow();
    expect(() => verifyDispatchHealth({ failed: false, exited: false }, { failed: false, exited: true })).toThrow();
    expect(() => verifyDispatchHealth({ failed: true, exited: true, stopped: true }, null, true)).toThrow();
    expect(() => verifyDispatchHealth({ failed: false, exited: true, stopped: true }, null, true)).not.toThrow();
  });
  it('waits for stdout closure even after the process group is gone', async () => {
    let finish;
    const session = { child: { pid: 123 }, exited: true, stdoutDone: new Promise(resolve => { finish = resolve; }) };
    const kill = (_pid, signal) => { if (signal === 0) throw Object.assign(new Error(), { code: 'ESRCH' }); };
    const completion = terminateSession(session, { kill, wait: async predicate => predicate() });
    await Promise.resolve();
    expect(session.stopped).not.toBe(true);
    finish();
    await completion;
    expect(session.stopped).toBe(true);
  });
  it('rejects a nonzero handler exit even when cleanup sent SIGTERM', () => {
    const root = mkdtempSync(join(import.meta.dirname, '.lifecycle-'));
    try {
      const executable = join(root, 'claude'), output = join(root, 'out');
      copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
      chmodSync(executable, 0o700);
      const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-gone', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: join(root, 'sent'), FAKE_TERM_CODE: '1' }, encoding: 'utf8', timeout: 10000 });
      expect(result.status).toBe(1);
      expect(existsSync(output)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  for (const flag of ['FAKE_FAIL_DURING_SENDER', 'FAKE_EXIT_AFTER_RECEIPT', 'FAKE_SIGNAL_AFTER_RECEIPT', 'FAKE_TRUNCATED_AFTER_RECEIPT', 'FAKE_NULL_AFTER_RECEIPT', 'FAKE_BAD_RESULT_AFTER_RECEIPT']) {
    it(`refuses ${flag} without recording a sighting`, () => {
      const root = mkdtempSync(join(import.meta.dirname, '.lifecycle-'));
      try {
        const executable = join(root, 'claude'), output = join(root, 'out'), sent = join(root, 'sent');
        copyFileSync(new URL('./fixtures/fake-inbox-host.mjs', import.meta.url), executable);
        chmodSync(executable, 0o700);
        const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-gone', output], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TMPDIR: root, FAKE_SENT: sent, [flag]: '1' }, encoding: 'utf8', timeout: 10000 });
        expect(result.status).toBe(1);
        expect(existsSync(output)).toBe(false);
        if (flag === 'FAKE_FAIL_DURING_SENDER') expect(existsSync(sent)).toBe(false);
        else expect(existsSync(sent)).toBe(true);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
});
