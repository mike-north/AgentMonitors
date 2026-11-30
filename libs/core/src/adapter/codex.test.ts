import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexAdapter } from './codex.js';
import { claudeCodeAdapter } from './claude.js';

describe('codexAdapter', () => {
  it('maps supported lifecycle hooks without an idle hook', () => {
    expect(codexAdapter.name).toBe('codex');
    expect(codexAdapter.hookEventMap).toEqual({
      'session-opened': 'SessionStart',
      'session-dormant': 'SessionEnd',
      'turn-interruptible': 'PreToolUse',
      'turn-ended': 'Stop',
      'pre-compact': 'PreCompact',
      'post-compact': 'PostCompact',
    });
  });
  it('uses an isolated safe path and identifies its sessions', () => {
    const input = codexAdapter.createSessionInput({
      workspacePath: '/workspace',
      hostSessionId: '../x',
    });
    expect(input.adapter).toBe('codex');
    expect(input.hookStatePath).toBe(
      path.join(
        '/workspace',
        '.agentmonitors',
        'codex-sessions',
        '~2e~2e~2fx',
        'hook-state.json',
      ),
    );
  });
  it('keeps ordinary ids readable and escapes absolute paths', () => {
    expect(
      codexAdapter.defaultHookStatePath({
        workspacePath: '/workspace',
        hostSessionId: 'session_123-abc',
      }),
    ).toBe(
      path.join(
        '/workspace',
        '.agentmonitors',
        'codex-sessions',
        'session_123-abc',
        'hook-state.json',
      ),
    );
    expect(
      codexAdapter.defaultHookStatePath({
        workspacePath: '/workspace',
        hostSessionId: '/var/tmp/escape',
      }),
    ).toBe(
      path.join(
        '/workspace',
        '.agentmonitors',
        'codex-sessions',
        '~2fvar~2ftmp~2fescape',
        'hook-state.json',
      ),
    );
  });
  it('does not share the Claude projection path for the same host id', () => {
    const input = { workspacePath: '/workspace', hostSessionId: 'same' };
    expect(codexAdapter.defaultHookStatePath(input)).not.toBe(
      claudeCodeAdapter.defaultHookStatePath(input),
    );
    expect(codexAdapter.createSessionInput(input).hookStatePath).toBe(
      codexAdapter.defaultHookStatePath(input),
    );
  });
  it('honors explicit session settings and projects hook state', () => {
    expect(
      codexAdapter.createSessionInput({
        hostSessionId: 's',
        agentIdentity: 'a',
        role: 'subagent',
        hookStatePath: '/custom',
      }),
    ).toEqual({
      adapter: 'codex',
      hostSessionId: 's',
      agentIdentity: 'a',
      role: 'subagent',
      hookStatePath: '/custom',
    });
    const state = {
      sessionId: 's',
      updatedAt: 'now',
      unread: { low: 0, normal: 1, high: 0, total: 1 },
      hasPendingHigh: false,
      hasPendingNormal: true,
      hasPendingLow: false,
      latestHighTitles: [],
    };
    expect(codexAdapter.materializeHookState(state)).toEqual(state);
  });
});
