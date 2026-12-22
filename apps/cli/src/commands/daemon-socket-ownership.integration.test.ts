/**
 * A stopping daemon must leave a successor's socket alone and must not be held
 * open by a silent client (002 §10.2). Real processes are required: the socket
 * is removed by the exiting process, and signals are delivered by the OS.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, onTestFinished } from 'vitest';
import { callDaemon, daemonAvailable } from '../daemon-ipc.js';

const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 10_000,
) {
  const deadline = performance.now() + timeoutMs;
  while (!(await condition())) {
    if (performance.now() >= deadline)
      throw new Error(`Timed out waiting for ${description}`);
    await delay(20);
  }
}

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), 'am-own-'));
  const monitorsDir = path.join(root, '.claude', 'monitors');
  mkdirSync(monitorsDir, { recursive: true });
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return { root, monitorsDir, socketPath: path.join(root, 'd.sock') };
}

async function startDaemon(ws: ReturnType<typeof workspace>) {
  const child: ChildProcess = spawn(
    process.execPath,
    [
      cli,
      'daemon',
      'run',
      ws.monitorsDir,
      '--socket',
      ws.socketPath,
      '--reap-after-ms',
      '0',
      '--poll-ms',
      '60000',
    ],
    {
      cwd: ws.root,
      env: { ...process.env, AGENTMONITORS_DB: path.join(ws.root, 'db') },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  onTestFinished(async () => {
    if (!exited()) child.kill('SIGKILL');
    await waitFor(exited, 'daemon exit at cleanup');
  });
  await waitFor(
    () => output.includes('daemon listening'),
    `daemon to listen: ${output}`,
  );
  return { child, exited };
}

/** A connected client that never sends a byte. */
async function silentClient(socketPath: string) {
  const client = net.connect(socketPath);
  client.on('error', () => undefined);
  onTestFinished(() => {
    client.destroy();
  });
  await new Promise((resolve) => client.once('connect', resolve));
}

describe.skipIf(process.platform === 'win32')('daemon socket ownership', () => {
  it('keeps the successor reachable after the stopped daemon finishes its last tick', async () => {
    const ws = workspace();
    let held: (() => void) | undefined;
    let requests = 0;
    // Only the first daemon's request is held, so its tick outlives `stop`.
    const api = createServer((_request, response) => {
      const answer = () => response.end('{"a":1}');
      if (requests++ === 0) held = answer;
      else answer();
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => {
      api.closeAllConnections();
      api.close();
    });
    const address = api.address();
    if (address === null || typeof address === 'string')
      throw new Error('API server has no port');
    writeFileSync(
      path.join(ws.monitorsDir, 'api.md'),
      [
        '---',
        'watch:',
        '  type: api-poll',
        `  url: http://127.0.0.1:${String(address.port)}/x`,
        'urgency: normal',
        '---',
        'Read the change.',
        '',
      ].join('\n'),
    );

    const first = await startDaemon(ws);
    await waitFor(() => held !== undefined, 'the first tick to be in flight');
    await callDaemon('stop', {}, { socketPath: ws.socketPath });
    await waitFor(() => !existsSync(ws.socketPath), 'the socket to be removed');
    await startDaemon(ws);
    expect(first.exited()).toBe(false);

    held?.();
    await waitFor(first.exited, 'the first daemon to exit');

    expect(existsSync(ws.socketPath)).toBe(true);
    await expect(daemonAvailable(ws.socketPath)).resolves.toBe(true);
  });

  it('serves a numeric --socket on that TCP port without touching files', async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, resolve));
    const { port } = probe.address() as net.AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    const ws = { ...workspace(), socketPath: String(port) };
    const namesake = path.join(ws.root, ws.socketPath);
    writeFileSync(namesake, 'not a socket');

    const daemon = await startDaemon(ws);
    await expect(daemonAvailable(ws.socketPath)).resolves.toBe(true);
    await callDaemon('stop', {}, { socketPath: ws.socketPath });
    await waitFor(daemon.exited, 'the daemon to exit');

    expect(daemon.child.exitCode).toBe(0);
    expect(readFileSync(namesake, 'utf8')).toBe('not a socket');
    expect(readdirSync(ws.root).sort()).toEqual(
      ['.claude', 'db', ws.socketPath].sort(),
    );
  });

  it.each(['SIGTERM', 'stop'] as const)(
    'exits on %s while a silent client stays connected',
    async (how) => {
      const ws = workspace();
      const daemon = await startDaemon(ws);
      await silentClient(ws.socketPath);

      if (how === 'SIGTERM') daemon.child.kill('SIGTERM');
      else await callDaemon('stop', {}, { socketPath: ws.socketPath });

      await waitFor(daemon.exited, 'the daemon to exit', 6_000);
      expect(daemon.child.exitCode).toBe(0);
      expect(existsSync(ws.socketPath)).toBe(false);
    },
  );
});
