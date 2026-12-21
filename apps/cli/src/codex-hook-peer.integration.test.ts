/** A completed IPC reply must not leave a foreground hook held by its peer. */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { expect, it } from 'vitest';
import { resolveSocketPath } from './daemon-ipc.js';
import { writeLocalState } from './local-state.js';

it('exits after a peer replies but keeps its socket open', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-peer-'));
  const socket = resolveSocketPath(path.join(root, 'daemon.sock'));
  const clients = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('data', (chunk) => {
      const request = JSON.parse(chunk.toString()) as {
        id: string;
        method: string;
      };
      client.write(
        `${JSON.stringify({ id: request.id, result: request.method === 'ping' ? { ok: true, protocol: 1 } : [] })}\n`,
      );
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, resolve);
    });
    writeLocalState(root, { enabled: true, socket });
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [
        path.resolve(__dirname, '../dist/index.cjs'),
        'hook',
        'session-end',
        '--host',
        'codex',
      ],
      { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    child.stdin.end(
      JSON.stringify({
        session_id: 'peer',
        cwd: root,
        hook_event_name: 'SessionEnd',
      }),
    );
    const result = await new Promise<number | null>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error('hook stayed alive after its peer replied'));
      }, 3500);
      child.on('error', reject);
      child.on('exit', (code) => {
        clearTimeout(timeout);
        resolve(code);
      });
    });
    expect(result).toBe(0);
    expect(Date.now() - started).toBeLessThan(3500);
  } finally {
    for (const client of clients) client.destroy();
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}, 6000);
