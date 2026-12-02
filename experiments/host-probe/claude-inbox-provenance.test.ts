/** Provenance and failure-boundary contracts for recorded inbox evidence. */
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { guardedCall, streamObservation, sendLine, terminateSession, verifyMarkerIdentity, markerIdentity, summarize, validateTrial, checkAppendIdentity, observeIdle, pendingAt } from './claude-inbox.mjs';

describe('evidence provenance and failure boundaries', () => {
  it('binds the single allowed call to a nonempty tool-use identifier', () => {
    const dir = mkdtempSync(join(import.meta.dirname, '.provenance-'));
    try {
      const counter = join(dir, 'counter'), options = { target: 'uds:/owned', message: 'hello', counter };
      expect(guardedCall({ tool_name: 'SendMessage', tool_input: { to: 'uds:/owned', message: 'hello' } }, options)).toBe('deny');
      expect(guardedCall({ tool_name: 'SendMessage', tool_use_id: 'use-1', tool_input: { to: 'uds:/owned', message: 'hello' } }, options)).toBe('allow');
      expect(JSON.parse(readFileSync(counter, 'utf8'))).toEqual({ toolUseId: 'use-1' });
      expect(guardedCall({ tool_name: 'SendMessage', tool_use_id: 'use-2', tool_input: { to: 'uds:/owned', message: 'hello' } }, options)).toBe('deny');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('rejects a replaced marker', () => {
    const dir = mkdtempSync(join(import.meta.dirname, '.provenance-'));
    try {
      const path = join(dir, 'owner');
      writeFileSync(path, 'old');
      const identity = markerIdentity(path);
      rmSync(path);
      writeFileSync(path, 'new');
      expect(() => verifyMarkerIdentity(path, identity)).toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('does not classify marker-bearing user metadata as inbound content', () => {
    expect(streamObservation({ type: 'user', uuid: 'MARK', message: { content: 'ordinary' } }, 'MARK')).toEqual([{ kind: 'marker-other', frameType: 'user', subtype: null }]);
    expect(streamObservation({ type: 'user', message: { content: [{ type: 'text', text: 'MARK' }] } }, 'MARK')).toEqual([{ kind: 'receiver-input', frameType: 'user', subtype: null }]);
  });
  it('reports a write whose callback has not confirmed flushing', async () => {
    const socket = Object.assign(new EventEmitter(), { write: vi.fn(), destroy: vi.fn() });
    const pending = sendLine('/fake', 'hello', '', false, { connector: () => socket });
    socket.emit('connect');
    socket.emit('close');
    expect(await pending).toMatchObject({ connection: 'connected', write: 'attempted-unconfirmed', termination: 'peer-closed' });
  });
  it('records idle loss and tests overlap at the flush rather than a later close', async () => {
    expect(await observeIdle({ exited: true, events: [] }, 0, 1, { wait: async () => false })).toBe('target-unavailable');
    expect(pendingAt({ at: 20 }, 10)).toBe(true);
    expect(pendingAt({ at: 20 }, 30)).toBe(false);
  });
  it('kills a surviving process group even after its leader exits', async () => {
    const signals = [];
    let groupAlive = true;
    const session = { child: { pid: 12 }, exited: false };
    const kill = (_pid, signal) => {
      signals.push(signal);
      if (signal === 'SIGTERM') session.exited = true;
      if (signal === 'SIGKILL') groupAlive = false;
      if (signal === 0 && !groupAlive) throw Object.assign(new Error(), { code: 'ESRCH' });
    };
    await terminateSession(session, { kill, wait: async predicate => predicate() });
    expect(signals).toContain('SIGKILL');
    expect(groupAlive).toBe(false);
  });
  it('rejects impossible marker frames and mixed source hashes', () => {
    const rows = [JSON.parse(readFileSync(new URL('./fixtures/synthetic-sighting.json', import.meta.url), 'utf8'))];
    const row = structuredClone(rows[0]);
    row.events.find(event => event.kind === 'receiver-marker').frameType = 'result';
    expect(() => validateTrial(row)).toThrow();
    const unguarded = structuredClone(rows[0]);
    unguarded.guard = null;
    expect(() => validateTrial(unguarded)).toThrow();
    expect(() => summarize([rows[0], { ...rows[0], sourceSha256: 'b'.repeat(64) }], '2.1.333')).toThrow();
  });
  it('refuses an incompatible existing output before launching', () => {
    const dir = mkdtempSync(join(import.meta.dirname, '.provenance-'));
    try {
      const path = join(dir, 'output');
      writeFileSync(path, readFileSync(new URL('./fixtures/synthetic-sighting.json', import.meta.url)));
      expect(() => checkAppendIdentity(path, 'b'.repeat(64), '2.1.333')).toThrow();
      const first = JSON.parse(readFileSync(path, 'utf8').split('\n')[0]);
      expect(() => checkAppendIdentity(path, first.sourceSha256, '2.1.334')).toThrow();
      const result = spawnSync(process.execPath, [new URL('./claude-inbox.mjs', import.meta.url).pathname, 'peer-idle', path], { encoding: 'utf8', env: { ...process.env, PATH: '', TMPDIR: dir }, timeout: 5000 });
      expect(result.stderr).toContain('Existing sightings have incompatible provenance');
      expect(result.stderr).not.toContain('startup');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
