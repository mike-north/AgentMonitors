/** The packed-install proof must execute the commands actually emitted by init. */
import { describe, expect, it } from 'vitest';
import {
  codexHookCommands,
  assertCompactCommands,
} from './codex-hook-replay.mjs';

describe('Codex hook configuration replay', () => {
  it('rejects swapped compact event commands', () => {
    expect(typeof assertCompactCommands).toBe('function');
    expect(() =>
      assertCompactCommands(
        new Map([
          ['PreCompact', 'agentmonitors hook post-compact --host codex'],
          ['PostCompact', 'agentmonitors hook pre-compact --host codex'],
        ]),
      ),
    ).toThrow();
  });
  it('extracts each installed event command without rewriting it', () => {
    const command = 'agentmonitors hook deliver --host codex';
    const config = {
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command }] }] },
    };
    expect(codexHookCommands(config, ['UserPromptSubmit'])).toEqual([
      { event: 'UserPromptSubmit', command },
    ]);
  });
  it('fails when the requested event is absent', () => {
    expect(() => codexHookCommands({ hooks: {} }, ['SessionStart'])).toThrow(
      /SessionStart/,
    );
  });
});
