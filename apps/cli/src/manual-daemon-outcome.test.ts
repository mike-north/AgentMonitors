/**
 * Manual commands must distinguish an unreachable daemon from a written
 * request whose result cannot be established (005 §17). The built executable
 * uses its real IPC deadline; the peer reads one request and withholds a reply.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { shellSingleQuote } from '@agentmonitors/core';
import { describe, expect, it } from 'vitest';
import { NO_WORKSPACE_DAEMON_MESSAGE } from './manual-daemon.js';
import { writeLocalState } from './local-state.js';

const cli = path.resolve(import.meta.dirname, '../dist/index.cjs');

/**
 * A short, unused Unix socket path for one fixture peer. Each call binds inside
 * its own fresh directory, so no other case, process or test-harness entry in
 * the shared temp root can already occupy the name, and the relative spelling
 * keeps the CLI's argument below its socket-path length limit.
 */
function fixtureSocketPath(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'k'));
  return path.relative(process.cwd(), path.join(directory, 'd'));
}

/** The daemon protocol frames one request line independently of socket chunks. */
function onRequestLine(
  socket: net.Socket,
  receive: (line: string) => void,
): void {
  socket.setEncoding('utf8');
  let buffer = '';
  const onData = (chunk: string): void => {
    buffer += chunk;
    const newline = buffer.indexOf('\n');
    if (newline === -1) return;
    socket.off('data', onData);
    receive(buffer.slice(0, newline));
  };
  socket.on('data', onData);
}

/** Diagnostics identify the contacted socket even when coordination now selects another. */
it('names the contacted workspace socket after coordination changes before a missing reply', async () => {
  const workspace = tmpdir();
  const socketPath = fixtureSocketPath();
  writeLocalState(workspace, { enabled: true, socket: socketPath });
  let received = false;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (!buffer.includes('\n') || received) return;
      received = true;
      writeLocalState(workspace, {
        enabled: true,
        socket: path.join(workspace, 'replacement.sock'),
      });
      socket.end();
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    const result = await run(
      ['events', 'list', '--session', 'session-1', '--format', 'json'],
      {
        ...process.env,
        AGENTMONITORS_SOCKET: undefined,
        CLAUDE_PROJECT_DIR: workspace,
      },
    );
    expect(received).toBe(true);
    expect(result.stderr).toBe(
      `Error: Request to the AgentMon daemon at ${socketPath} got no reply (AgentMon daemon at ${socketPath} closed the connection without a reply); the daemon is running but did not answer.\n`,
    );
    expect(result.stdout).toBe('');
    expect(result.code).toBe(3);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** Expected actions and inspection commands come from the CLI contract. */
const commands = [
  {
    args: ['session', 'open', '--host-session-id', 'host'],
    method: 'session.open',
    action: 'Session open',
    check: 'agentmonitors session list',
  },
  {
    args: ['session', 'close', 'session-1'],
    method: 'session.close',
    action: 'Session close',
    check: 'agentmonitors session list',
  },
  {
    args: ['events', 'ack', '--session', 'session-1'],
    method: 'events.ack',
    action: 'Events ack',
    check: "agentmonitors events list --session 'session-1' --unread",
  },
  {
    args: [
      'hook',
      'claim',
      '--session',
      'session-1',
      '--lifecycle',
      'turn-idle',
    ],
    method: 'hook.claim',
    action: 'Hook claim',
    check: "agentmonitors events list --session 'session-1'",
  },
  {
    args: [
      'watch',
      'declare',
      'schedule',
      '--session',
      'session-1',
      '--scope',
      'cron=* * * * *',
    ],
    method: 'watch.declare',
    action: 'Watch declare',
    check: "agentmonitors watch list --session 'session-1'",
  },
  {
    args: ['watch', 'cancel', 'watch-1', '--session', 'session-1'],
    method: 'watch.cancel',
    action: 'Watch cancel',
    check: "agentmonitors watch list --session 'session-1'",
  },
  { args: ['session', 'list'], method: 'session.list' },
  { args: ['events', 'list', '--session', 'session-1'], method: 'events.list' },
  { args: ['watch', 'list', '--session', 'session-1'], method: 'watch.list' },
];

/** Methods whose commands fall back to the persisted store with no daemon (issue #802). */
const STORE_FALLBACK = new Set([
  'session.open',
  'session.close',
  'session.list',
  'events.list',
  'events.ack',
]);

/** Capture both channels without blocking the peer's request reader. */
async function run(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (data: string) => {
    stdout += data;
  });
  child.stderr.setEncoding('utf8').on('data', (data: string) => {
    stderr += data;
  });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    return { code, stdout, stderr };
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

/** Both directories have a daemon at the same relative socket path. */
it.each([
  [
    'declare',
    [
      'watch',
      'declare',
      'schedule',
      '--session',
      'session-1',
      '--scope',
      'cron=* * * * *',
    ],
  ],
  ['cancel', ['watch', 'cancel', 'watch-1', '--session', 'session-1']],
])(
  'executes the printed watch %s check from another directory',
  async (_name, args) => {
    const first = fixtureSocketPath();
    const second = fixtureSocketPath();
    const methods: string[] = [];
    const otherMethods: string[] = [];
    const peer = (seen: string[]) =>
      net.createServer((socket) => {
        onRequestLine(socket, (line) => {
          const request = JSON.parse(line) as {
            id: string;
            method: string;
            params: { sessionId?: string };
          };
          seen.push(request.method);
          if (request.method === 'watch.list') {
            expect(request.params.sessionId).toBe('session-1');
            socket.end(`${JSON.stringify({ id: request.id, result: [] })}\n`);
          } else socket.end();
        });
      });
    const original = peer(methods);
    const other = peer(otherMethods);
    try {
      await new Promise<void>((resolve, reject) => {
        original.once('error', reject);
        original.listen(first, resolve);
      });
      await new Promise<void>((resolve, reject) => {
        other.once('error', reject);
        other.listen(second, resolve);
      });
      const firstDir = path.resolve(path.dirname(first));
      const secondDir = path.resolve(path.dirname(second));
      const socket = path.basename(first);
      const env = { ...process.env, AGENTMONITORS_SOCKET: socket };
      const result = await run([...args, '--socket', socket], env, firstDir);
      expect(result.code).toBe(3);
      const command = result.stderr.match(/Check with `([^`]+)`/)?.[1];
      if (command === undefined) throw new Error(result.stderr);
      const entry = `${shellSingleQuote(process.execPath)} ${shellSingleQuote(cli)}`;
      const child = spawn(
        '/bin/sh',
        ['-c', `agentmonitors() { ${entry} "$@"; }; ${command}`],
        { cwd: secondDir, env },
      );
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      expect(code).toBe(0);
      expect(methods).toEqual([`watch.${_name}`, 'watch.list']);
      expect(otherMethods).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => original.close(() => resolve()));
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  },
);

/** A failed recipient lookup never sent a post. */
it('preserves the unreachable-daemon error for an unanswered post recipient lookup', async () => {
  const socketPath = fixtureSocketPath();
  const methods: string[] = [];
  const server = net.createServer((socket) => {
    onRequestLine(socket, (line) => {
      const request = JSON.parse(line) as { method: string };
      methods.push(request.method);
      socket.end();
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    const result = await run([
      'post',
      'hello',
      '--session',
      'session-1',
      '--socket',
      socketPath,
    ]);
    expect(methods).toEqual(['session.list']);
    expect(result.stderr).toBe(`Error: ${NO_WORKSPACE_DAEMON_MESSAGE}\n`);
    expect(result.stdout).toBe('');
    expect(result.code).toBe(1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe.each(['text', 'json'])(
  'manual daemon diagnostics with %s output',
  (format) => {
    it.each(commands)(
      '$method reports an unknown outcome after a written request',
      async ({ args, method, ...mutation }) => {
        const socketPath = fixtureSocketPath();
        const methods: string[] = [];
        const sockets = new Set<net.Socket>();
        const server = net.createServer((socket) => {
          sockets.add(socket);
          socket.once('close', () => sockets.delete(socket));
          socket.on('error', () => undefined);
          socket.setEncoding('utf8');
          let buffer = '';
          socket.on('data', (chunk: string) => {
            buffer += chunk;
            if (!buffer.includes('\n')) return;
            const request: unknown = JSON.parse(
              buffer.slice(0, buffer.indexOf('\n')),
            );
            if (
              typeof request === 'object' &&
              request !== null &&
              'method' in request &&
              typeof request.method === 'string'
            ) {
              methods.push(request.method);
            }
            // Keep the connection open without replying, exercising the real timeout.
          });
        });
        try {
          await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(socketPath, resolve);
          });
          const result = await run([
            ...args,
            '--socket',
            socketPath,
            ...(method === 'events.ack' ? [] : ['--format', format]),
          ]);
          expect(methods).toEqual([method]);
          const cause = `Timed out waiting for AgentMon daemon at ${socketPath}`;
          if ('action' in mutation) {
            const cwd = process.cwd();
            const absolute = `${cwd}/${socketPath}`;
            const check =
              Buffer.byteLength(absolute) <= 100
                ? `${mutation.check} --socket ${shellSingleQuote(absolute)}`
                : `cd ${shellSingleQuote(cwd)} && ${mutation.check} --socket ${shellSingleQuote(socketPath)}`;
            expect(result.stderr).toBe(
              `Error: ${mutation.action} outcome unknown: the daemon received the request but no reply arrived (${cause}). It may already have been applied, or may still be applied. Check with \`${check}\` before running it again.\n`,
            );
          } else {
            expect(result.stderr).toBe(
              `Error: Request to the AgentMon daemon at ${socketPath} got no reply (${cause}); the daemon is running but did not answer.\n`,
            );
          }
          expect(result.stderr).not.toContain(NO_WORKSPACE_DAEMON_MESSAGE);
          expect(result.stderr).not.toContain('No daemon running');
          expect(result.stdout).toBe('');
          expect(result.code).toBe(3);
        } finally {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      },
    );

    // These commands use the workspace's persisted store when no daemon
    // accepts the connection (issue #802); headless-consumer.integration.test.ts
    // covers that path. Every other manual command keeps the diagnostic.
    it.each(commands.filter(({ method }) => !STORE_FALLBACK.has(method)))(
      '$method preserves the unreachable-daemon diagnostic',
      async ({ args, method }) => {
        const result = await run([
          ...args,
          '--socket',
          fixtureSocketPath(),
          ...(method === 'events.ack' ? [] : ['--format', format]),
        ]);
        expect(result.stderr).toBe(`Error: ${NO_WORKSPACE_DAEMON_MESSAGE}\n`);
        expect(result.stdout).toBe('');
        expect(result.code).toBe(1);
      },
    );
  },
);
