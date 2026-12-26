/**
 * How `session start` reads each kind of `baselines.pending` answer (002 §2.10),
 * against a real socket that replies as a daemon would on the wire.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { waitForBaselines } from './baseline-wait.js';
import { daemonMethods } from './daemon-methods.js';

let root = '';
let socketPath = '';
let server: net.Server | undefined;
let requests = 0;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'bw-'));
  socketPath = path.join(root, 'd.sock');
  requests = 0;
});

afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise((resolve) => running.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

/** Answer the n-th request with `reply(n)`; `undefined` stays silent. */
async function daemon(reply: (n: number) => object | undefined) {
  server = net.createServer((socket) => {
    socket.once('data', (data) => {
      const { id } = JSON.parse(data.toString()) as { id: string };
      const body = reply(++requests);
      if (body) socket.end(`${JSON.stringify({ id, ...body })}\n`);
      else socket.on('end', () => socket.end());
    });
  });
  const listening = server;
  await new Promise<void>((resolve) => listening.listen(socketPath, resolve));
}

const wait = () => waitForBaselines('/workspace', socketPath);

it('says nothing to a daemon that does not know the request', async () => {
  await daemon(() => ({
    id: 'invalid',
    error: 'Invalid JSON request.',
  }));
  await expect(wait()).resolves.toBeUndefined();
  expect(requests).toBe(1);
});

it('says so when the daemon does not observe the workspace', async () => {
  await daemon(() => ({ result: null }));
  await expect(wait()).resolves.toContain('does not observe this workspace');
  expect(requests).toBe(1);
});

it('stops at once on a daemon error and repeats it', async () => {
  await daemon(() => ({ error: 'Duplicate monitor ids in /m: "a"' }));
  const notice = await wait();
  expect(notice).toContain(
    'could not check first baselines: Duplicate monitor ids in /m: "a"',
  );
  expect(notice).not.toContain('unreachable');
  expect(requests).toBe(1);
});

it('stops at once when the daemon is gone', async () => {
  const startedAt = Date.now();
  await expect(wait()).resolves.toContain('the daemon is unreachable');
  expect(Date.now() - startedAt).toBeLessThan(2_000);
});

it('asks again after a timeout', async () => {
  await daemon((n) =>
    n === 1 ? undefined : { result: { pending: [], failed: [] } },
  );
  await expect(wait()).resolves.toBeUndefined();
  expect(requests).toBe(2);
}, 10_000);

it('matches a symlinked spelling of the observed workspace', async () => {
  const workspace = path.join(root, 'project');
  const alias = path.join(root, 'alias');
  mkdirSync(workspace);
  symlinkSync(workspace, alias);
  const status = { pending: ['notes'], failed: [] };
  const pendingBaselines = vi.fn(() => Promise.resolve(status));

  const reply = await daemonMethods['baselines.pending'].dispatch(
    { workspacePath: alias },
    {
      runtime: { pendingBaselines },
      observationLoop: { monitorsDir: 'monitors', workspacePath: workspace },
    } as unknown as Parameters<
      (typeof daemonMethods)['baselines.pending']['dispatch']
    >[1],
  );

  expect(reply).toEqual(status);
  // Monitor state is keyed by the daemon's own spelling.
  expect(pendingBaselines).toHaveBeenCalledWith('monitors', workspace);
});
