/** A valid rejected request must not retire an otherwise usable control connection. */
import { expect, it, vi } from 'vitest';
const fake = vi.hoisted(() => ({
  errorVersion: undefined as string | undefined,
}));

vi.mock('undici', () => {
  class Socket {
    private readonly listeners = new Map<
      string,
      (event: { data?: string }) => void
    >();
    constructor() {
      queueMicrotask(() => this.listeners.get('open')?.({}));
    }
    addEventListener(
      name: string,
      callback: (event: { data?: string }) => void,
    ) {
      this.listeners.set(name, callback);
    }
    send(frame: string) {
      const request = JSON.parse(frame) as { id?: number; method: string };
      if (request.id === undefined) return;
      const response =
        request.method === 'turn/steer'
          ? {
              id: request.id,
              ...(fake.errorVersion ? { jsonrpc: fake.errorVersion } : {}),
              error: { code: -32000, message: 'turn ended' },
            }
          : {
              id: request.id,
              result:
                request.method === 'initialize'
                  ? {
                      codexHome: '/test',
                      platformFamily: 'unix',
                      platformOs: 'test',
                      userAgent: 'fake',
                    }
                  : { data: ['thread'] },
            };
      queueMicrotask(() =>
        this.listeners.get('message')?.({ data: JSON.stringify(response) }),
      );
    }
  }
  return {
    Client: class {
      destroy() {
        return Promise.resolve();
      }
    },
    WebSocket: Socket,
    buildConnector: () => () => undefined,
  };
});

import { CodexControl, CodexRequestRejectedError } from './codex-control.js';

it('retires the connection for an error frame with an invalid JSON-RPC version', async () => {
  fake.errorVersion = '1.0';
  const closed = vi.fn();
  const control = new CodexControl('/test/socket', closed, 1000);
  try {
    await control.initialize();
    await expect(control.request('turn/steer', {})).rejects.not.toBeInstanceOf(
      CodexRequestRejectedError,
    );
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    fake.errorVersion = undefined;
    control.close();
  }
});

it('keeps the connection open to revalidate after a steer rejection', async () => {
  const closed = vi.fn();
  const control = new CodexControl('/test/socket', closed, 1000);
  await control.initialize();
  await expect(control.request('turn/steer', {})).rejects.toBeInstanceOf(
    CodexRequestRejectedError,
  );
  expect(closed).not.toHaveBeenCalled();
  await expect(control.request('thread/loaded/list', {})).resolves.toEqual({
    data: ['thread'],
  });
  control.close();
});
