/** Codex hook eligibility follows the measured host contract. */
import {
  readFileSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import {
  codexLifecycleForEvent,
  serializeHookOutput,
  matchesHookSession,
} from './hook.js';
import { parseHookPayload } from '../hook-payload.js';
import { writeLocalState } from '../local-state.js';

describe('Codex hook contract', () => {
  const artifact = JSON.parse(
    readFileSync(
      resolve(
        __dirname,
        '../../../../experiments/host-probe/results/codex-cli-0.172.0.json',
      ),
      'utf8',
    ),
  ) as {
    hooks: Record<string, { stdinFields: string[]; additionalContext: string }>;
  };

  it('reads only fields present in every measured hook payload', () => {
    for (const hook of Object.values(artifact.hooks)) {
      expect(hook.stdinFields).toEqual(
        expect.arrayContaining(['session_id', 'cwd', 'hook_event_name']),
      );
      const input = Object.fromEntries(
        hook.stdinFields.map((field) => [field, `sentinel:${field}`]),
      );
      expect(parseHookPayload(JSON.stringify(input))).toEqual({
        session_id: input.session_id,
        cwd: input.cwd,
        hook_event_name: input.hook_event_name,
      });
    }
  });

  it('maps precisely the events that echoed advisory context', () => {
    for (const [event, hook] of Object.entries(artifact.hooks)) {
      expect(codexLifecycleForEvent(event) !== undefined).toBe(
        hook.additionalContext === 'echoed',
      );
      if (hook.additionalContext === 'echoed')
        expect(codexLifecycleForEvent(event)).toBe(
          event === 'SessionStart' ? 'post-compact' : 'turn-interruptible',
        );
    }
  });

  it('emits exactly the measured Codex envelope', () => {
    const output = {
      continue: true as const,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: 'text',
      },
    };
    expect(JSON.parse(serializeHookOutput(output, 'codex'))).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: 'text',
      },
    });
  });

  it('resolves identical host ids in their own adapter namespace', () => {
    const sessions = [
      { hostSessionId: 'shared', adapter: 'codex' },
      { hostSessionId: 'shared', adapter: 'claude-code' },
    ];
    expect(
      sessions.find((session) =>
        matchesHookSession(session, 'shared', 'claude'),
      )?.adapter,
    ).toBe('claude-code');
    expect(
      sessions.find((session) => matchesHookSession(session, 'shared', 'codex'))
        ?.adapter,
    ).toBe('codex');
  });

  it('exits successfully on incomplete hook input', async () => {
    const child = spawn(
      process.execPath,
      [
        resolve(__dirname, '../../dist/index.cjs'),
        'hook',
        'deliver',
        '--host',
        'codex',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stdin.write('{');
    const code = await new Promise<number | null>((resolveExit, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('hook did not exit'));
      }, 3000);
      child.on('error', reject);
      child.on('exit', (status) => {
        clearTimeout(timer);
        resolveExit(status);
      });
    });
    expect(code).toBe(0);
    expect(stdout).toBe('');
  });

  it('survives a closed stdout during the disabled-monitor advisory', async () => {
    const ws = mkdtempSync(resolve(tmpdir(), 'codex-pipe-'));
    try {
      const monitor = resolve(ws, '.claude/monitors/example');
      mkdirSync(monitor, { recursive: true });
      writeFileSync(resolve(monitor, 'MONITOR.md'), 'invalid monitor');
      const child = spawn(
        process.execPath,
        [
          resolve(__dirname, '../../dist/index.cjs'),
          'hook',
          'session-start',
          '--host',
          'codex',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      child.stdout.destroy();
      child.stdin.end(
        JSON.stringify({
          session_id: 'pipe',
          cwd: ws,
          hook_event_name: 'SessionStart',
        }),
      );
      const status = await new Promise<number | null>((done, reject) => {
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('hook did not exit'));
        }, 3000);
        child.on('error', reject);
        child.on('exit', (code) => {
          clearTimeout(timer);
          done(code);
        });
      });
      expect(status).toBe(0);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('returns promptly while an unavailable daemon starts in the background', async () => {
    const ws = mkdtempSync(resolve(tmpdir(), 'codex-cold-'));
    try {
      writeLocalState(ws, {
        enabled: true,
        socket: ws,
        db: resolve(ws, 'db.sqlite'),
      });
      const child = spawn(
        process.execPath,
        [
          resolve(__dirname, '../../dist/index.cjs'),
          'hook',
          'session-start',
          '--host',
          'codex',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stdin.end(
        JSON.stringify({
          session_id: 'cold',
          cwd: ws,
          hook_event_name: 'SessionStart',
        }),
      );
      const status = await new Promise<number | null>((done, reject) => {
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('hook did not exit'));
        }, 3000);
        child.on('error', reject);
        child.on('exit', (code) => {
          clearTimeout(timer);
          done(code);
        });
      });
      expect(status).toBe(0);
      expect(output).toBe('');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
