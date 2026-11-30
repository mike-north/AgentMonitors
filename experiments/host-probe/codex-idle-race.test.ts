/** The cross-connection probe may mutate only identities returned by its own thread starts. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createRaceClients, isRaceOutputName, loadProbeWebSocket, markerSightings, recordTrialNotification, runWithCrashArtifact } from './codex-idle-race.mjs';

/** Filesystem and child-process cases use a disposable fixture under the configured temp root. */
function withTempDirectory(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'codex-idle-race-test-'));
  try { run(root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

describe('Codex idle race probe', () => {
  it('shares creation authority across connections while blocking foreign targets and methods', async () => {
    const user = vi.fn(async () => ({ thread: { id: 'created' } }));
    const delivery = vi.fn(async () => ({}));
    const clients = createRaceClients(user, delivery);
    for (const client of [clients.user, clients.delivery]) {
      for (const method of ['turn/start', 'thread/inject_items']) {
        await expect(client(method, { threadId: 'foreign' })).rejects.toThrow(/created/);
      }
    }
    expect(user).not.toHaveBeenCalled();
    expect(delivery).not.toHaveBeenCalled();

    expect(await clients.startThread({})).toBe('created');
    await clients.user('turn/start', { threadId: 'created' });
    await clients.delivery('thread/inject_items', { threadId: 'created' }, 'delivery');
    for (const method of ['thread/resume', 'thread/start', 'turn/steer']) {
      await expect(clients.delivery(method, { threadId: 'created' })).rejects.toThrow();
    }
    expect(user).toHaveBeenCalledTimes(2);
    expect(delivery).toHaveBeenCalledExactlyOnceWith('thread/inject_items', { threadId: 'created' }, 'delivery');
  });

  it('does not register a failed or malformed thread start', async () => {
    const user = vi.fn().mockResolvedValueOnce({ error: { code: -32602 } }).mockResolvedValueOnce({ thread: { id: '' } });
    const delivery = vi.fn();
    const clients = createRaceClients(user, delivery);
    await expect(clients.startThread({})).rejects.toThrow();
    await expect(clients.startThread({})).rejects.toThrow();
    await expect(clients.delivery('turn/start', { threadId: '' })).rejects.toThrow();
    expect(delivery).not.toHaveBeenCalled();
  });

  it('keeps marker sightings in their actual item roles without recording item text', () => {
    const markers = { user: 'USER_MARK', delivery: 'DELIVERY_MARK' };
    expect(markerSightings({ type: 'message', role: 'user', content: [{ text: 'private DELIVERY_MARK' }] }, markers))
      .toEqual([{ marker: 'delivery', role: 'user' }]);
    expect(markerSightings({ type: 'agentMessage', text: 'private USER_MARK DELIVERY_MARK' }, markers))
      .toEqual([{ marker: 'user', role: 'assistant' }, { marker: 'delivery', role: 'assistant' }]);
    expect(markerSightings({ type: 'reasoning', text: 'DELIVERY_MARK' }, markers)).toEqual([]);
  });

  it('ignores unscoped notifications before creation, empty identities, and unrelated threads', () => {
    const record = vi.fn();
    const message = (params: object) => ({ method: 'thread/status/changed', params });
    recordTrialNotification(message({}), { trace: [] }, record);
    recordTrialNotification(message({ threadId: '' }), { threadId: '', trace: [] }, record);
    recordTrialNotification(message({ threadId: 'foreign' }), { threadId: 'owned', trace: [] }, record);
    recordTrialNotification(message({ threadId: 42 }), { threadId: 42, trace: [] }, record);
    expect(record).not.toHaveBeenCalled();

    recordTrialNotification(message({ threadId: 'owned', status: { type: 'active' } }), { threadId: 'owned', trace: [] }, record);
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'notification', status: 'active' }));
  });

  it('records a sanitized notification error and continues processing the next frame', () => {
    const record = vi.fn();
    const trial = { threadId: 'owned', markers: { delivery: 'DELIVERY_MARK' }, trace: [] };
    recordTrialNotification({
      method: 'item/completed',
      params: { threadId: 'owned', item: { type: 'userMessage', content: [{ text: { toString: null, valueOf: null, private: 'secret' } }] } },
    }, trial, record);
    recordTrialNotification({ method: 'thread/status/changed', params: { threadId: 'owned', status: { type: 'active' } } }, trial, record);
    expect(record.mock.calls).toEqual([
      [{ event: 'notification-error' }],
      [expect.objectContaining({ event: 'notification', status: 'active' })],
    ]);
  });

  it('accepts the documented dotted version in the output filename', () => {
    expect(isRaceOutputName('codex-idle-race-0.172.0.json')).toBe(true);
    expect(isRaceOutputName('codex-idle-race-0.172.0-repeat.json')).toBe(true);
    expect(isRaceOutputName('../codex-idle-race-0.172.0.json')).toBe(false);
    expect(isRaceOutputName('codex-idle-race-0.172.0.json/other')).toBe(false);
    expect(isRaceOutputName('codex-idle-race-0.172.0.json\n')).toBe(false);
  });

  it('loads only the stand-alone package dependency even when a parent has ws', () => {
    withTempDirectory(root => {
      const packageRoot = join(root, 'host-probe');
      const parentWs = join(root, 'node_modules', 'ws');
      const localWs = join(packageRoot, 'node_modules', 'ws');
      const packageUrl = pathToFileURL(join(packageRoot, 'package.json'));
      mkdirSync(packageRoot);
      mkdirSync(parentWs, { recursive: true });
      writeFileSync(join(parentWs, 'index.js'), 'module.exports = "parent";');
      expect(() => loadProbeWebSocket(packageUrl)).toThrow();
      mkdirSync(localWs, { recursive: true });
      writeFileSync(join(localWs, 'index.js'), 'module.exports = "local";');
      expect(loadProbeWebSocket(packageUrl)).toBe('local');
    });
  });

  it.each(['uncaughtException', 'unhandledRejection'])('writes the active trace and exits on %s with complete false', kind => {
    withTempDirectory(root => {
      const output = join(root, 'receipt.json');
      const child = join(root, 'crash.mjs');
      const probeUrl = new URL('./codex-idle-race.mjs', import.meta.url).href;
      writeFileSync(child, `import { runWithCrashArtifact } from ${JSON.stringify(probeUrl)};
const [output, kind] = process.argv.slice(2);
const artifact = { complete: false, trials: [{ outcome: 'observed' }] };
const active = { threadId: 'private-id', trace: [{ event: 'send' }] };
await runWithCrashArtifact(output, artifact, () => new Promise(() => {
  setImmediate(() => {
    if (kind === 'uncaughtException') throw new Error('private crash text');
    Promise.reject(new Error('private crash text'));
  });
}), () => active);
`);
      const result = spawnSync(process.execPath, [child, output, kind], { encoding: 'utf8', timeout: 5_000 });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      const text = readFileSync(output, 'utf8');
      expect(text).not.toContain('private-id');
      expect(text).not.toContain('private crash text');
      expect(JSON.parse(text)).toMatchObject({
        complete: false,
        fatal: kind,
        trials: [{ outcome: 'observed' }, { outcome: 'probe-error', trace: [{ event: 'send' }] }],
      });
    });
  });

  it('marks complete only when the probe body returns successfully', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codex-idle-race-test-'));
    try {
      const failed = join(root, 'failed.json');
      const successful = join(root, 'successful.json');
      await expect(runWithCrashArtifact(failed, { trials: [] }, async () => { throw new Error('initialization failed'); })).rejects.toThrow('initialization failed');
      await runWithCrashArtifact(successful, { trials: [] }, async () => {});
      expect(JSON.parse(readFileSync(failed, 'utf8')).complete).toBe(false);
      expect(JSON.parse(readFileSync(successful, 'utf8')).complete).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
