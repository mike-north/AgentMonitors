/** A lost daemon response is bounded without acknowledging its leased row. */
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  unread: true,
  leased: false,
  connected: false,
  destroyed: false,
  ttl: 150,
}));
vi.mock('./hook-payload.js', () => ({
  readHookPayload: vi.fn().mockResolvedValue({
    session_id: 'host',
    cwd: '/owned',
    hook_event_name: 'SessionStart',
  }),
}));
vi.mock('./local-state.js', () => ({
  readLocalState: vi
    .fn()
    .mockReturnValue({ enabled: true, socket: '/owned/daemon.sock' }),
}));
vi.mock('./transport-heartbeat.js', () => ({
  writeTransportHeartbeat: vi.fn(),
}));
vi.mock('node:net', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:net')>();
  const { EventEmitter } = await import('node:events');
  class SilentSocket extends EventEmitter {
    setTimeout(): this {
      return this;
    }
    setEncoding(): this {
      return this;
    }
    connect(): this {
      state.connected = true;
      queueMicrotask(() => this.emit('connect'));
      return this;
    }
    write(data: string): boolean {
      const request = JSON.parse(data) as { id: string; method: string };
      if (request.method === 'ping' || request.method === 'session.list') {
        const result =
          request.method === 'ping'
            ? { ok: true, protocol: 1 }
            : [
                {
                  id: 's',
                  hostSessionId: 'host',
                  adapter: 'codex',
                  role: 'lead',
                  agentIdentity: 'codex',
                  hookStatePath: '/owned/hook-state.json',
                  status: 'active',
                  baselineAt: '2026-01-01T00:00:00.000Z',
                  lastActiveAt: '2026-01-01T00:00:00.000Z',
                  createdAt: '2026-01-01T00:00:00.000Z',
                  updatedAt: '2026-01-01T00:00:00.000Z',
                },
              ];
        queueMicrotask(() =>
          this.emit('data', `${JSON.stringify({ id: request.id, result })}\n`),
        );
        return true;
      }
      state.leased = true;
      setTimeout(() => {
        state.leased = false;
      }, state.ttl);
      return true;
    }
    destroy(): this {
      state.destroyed = true;
      return this;
    }
    end(): this {
      return this;
    }
  }
  return {
    ...original,
    default: { ...original.default, Socket: SilentSocket },
  };
});

import { callDaemonAtSocket } from './daemon-ipc.js';
import { runCodexHook } from './codex-hook-deadline.js';
import { hookCommand } from './commands/hook.js';

describe('Codex hook with a silent daemon socket', () => {
  it('destroys the one-request socket when the peer replies without closing', async () => {
    state.destroyed = false;
    const response = await runCodexHook(
      () => callDaemonAtSocket('/owned/fake.sock', 'ping', {}),
      100,
    );
    expect(response).toEqual({ ok: true, protocol: 1 });
    expect(state.destroyed).toBe(true);
  });
  it('does not connect an RPC once the monotonic cutoff has passed', async () => {
    state.connected = false;
    let now = 0;
    await runCodexHook(
      async () => {
        now = 95;
        await callDaemonAtSocket('/owned/fake.sock', 'hook.reserve', {
          sessionId: 's',
          lifecycle: 'turn-interruptible',
        });
      },
      100,
      () => now,
    );
    expect(state.connected).toBe(false);
  });
  it('returns zero by the deadline and keeps the row unread after its lease expires', async () => {
    const started = Date.now();
    let exitCode = 0;
    let stdout = '';
    await runCodexHook(async () => {
      try {
        await callDaemonAtSocket('/owned/fake.sock', 'hook.reserve', {
          sessionId: 's',
          lifecycle: 'turn-interruptible',
        });
        stdout = 'unexpected';
      } catch {
        exitCode = 0;
      }
    }, 100);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(state.connected).toBe(true);
    expect(state.destroyed).toBe(true);
    expect(exitCode).toBe(0);
    expect(stdout).toBe('');
    expect(state.unread).toBe(true);
    expect(state.leased).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(state.leased).toBe(false);
    expect(state.unread).toBe(true);
  });

  it('bounds the actual hook action when the daemon accepts reserve but never replies', async () => {
    state.ttl = 2300;
    state.destroyed = false;
    let stdout = '';
    const previousExitCode = process.exitCode;
    const spy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        stdout += String(chunk);
        return true;
      });
    const started = Date.now();
    try {
      await hookCommand.parseAsync([
        'node',
        'test',
        'deliver',
        '--host',
        'codex',
      ]);
      expect(Date.now() - started).toBeLessThan(2600);
      expect(process.exitCode ?? 0).toBe(0);
      expect(stdout).toBe('');
      expect(state.leased).toBe(true);
      expect(state.destroyed).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 650));
      expect(state.leased).toBe(false);
      expect(state.unread).toBe(true);
    } finally {
      spy.mockRestore();
      process.exitCode = previousExitCode;
    }
  }, 5000);

  it('names a hook deadline in debug diagnostics when daemon IPC stalls', async () => {
    let stderr = '';
    const previousExitCode = process.exitCode;
    const spy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        stderr += String(chunk);
        return true;
      });
    try {
      await hookCommand.parseAsync([
        'node',
        'test',
        'deliver',
        '--host',
        'codex',
        '--debug',
      ]);
      expect(stderr).toMatch(
        /(?:Codex hook|Hook) deadline (?:exceeded|reached)/i,
      );
    } finally {
      spy.mockRestore();
      process.exitCode = previousExitCode;
    }
  }, 5000);
});
