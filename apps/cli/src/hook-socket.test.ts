import { describe, expect, it } from 'vitest';
import { resolveHookSocket } from './hook-socket.js';

describe('hook socket resolution', () => {
  it('requires a configured socket and gives a hook flag precedence over workspace state', () => {
    expect(resolveHookSocket({ enabled: true })).toBeUndefined();
    expect(
      resolveHookSocket({ enabled: true, socket: '/workspace.sock' }),
    ).toBe('/workspace.sock');
    expect(
      resolveHookSocket(
        { enabled: true, socket: '/workspace.sock' },
        '/override.sock',
      ),
    ).toBe('/override.sock');
  });
});
