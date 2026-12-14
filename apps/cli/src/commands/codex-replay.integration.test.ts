/** Replay captured Codex stdin against an isolated workspace and daemon. */
import { doctorTestEnv } from '../doctor-environment.test-support.js';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { resolveSocketPath } from '../daemon-ipc.js';
import { writeLocalState } from '../local-state.js';

const names = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'PreCompact',
  'PostCompact',
  'SessionEnd',
] as const;
const fixtures = new Map<string, Buffer>();
const missing: string[] = [];
for (const name of names) {
  const file = path.join(
    __dirname,
    'fixtures/codex-0.172.0',
    `${name}.stdin.json`,
  );
  try {
    fixtures.set(name, readFileSync(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    missing.push(file);
  }
}

/** Replace only a documented token, leaving every other byte untouched. */
function replaceToken(input: Buffer, token: string, value: string): Buffer {
  const needle = Buffer.from(token);
  const replacement = Buffer.from(JSON.stringify(value).slice(1, -1));
  const parts: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const index = input.indexOf(needle, offset);
    if (index < 0) break;
    parts.push(input.subarray(offset, index), replacement);
    offset = index + needle.length;
  }
  parts.push(input.subarray(offset));
  return Buffer.concat(parts);
}

describe('Codex captured hook input', () => {
  it.skipIf(missing.length > 0)(
    `replays captures from an owned workspace; missing: ${missing.join(', ')}`,
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'codex-replay-'));
      const ws = path.join(root, 'workspace');
      const caller = path.join(root, 'caller');
      const home = path.join(root, 'home');
      const db = path.join(root, 'runtime.db');
      const socket = resolveSocketPath(path.join(root, 'daemon.sock'));
      const cli = path.resolve(__dirname, '../../dist/index.cjs');
      const payload = (name: string): Buffer => {
        const raw = fixtures.get(name);
        if (!raw) throw new Error(`Missing capture ${name}`);
        return replaceToken(
          replaceToken(raw, '__CODEX_CAPTURE_WORKSPACE__', ws),
          '__CODEX_CAPTURE_HOME__',
          home,
        );
      };
      const run = (args: string[], input?: Buffer) => {
        const result = spawnSync(process.execPath, [cli, ...args], {
          cwd: caller,
          input,
          encoding: 'utf8',
          timeout: 10_000,
          env: process.env,
        });
        if (result.error) throw result.error;
        expect(result.status, result.stderr).toBe(0);
        return result.stdout;
      };
      const hook = (command: string, name: string, extra: string[] = []) =>
        run(['hook', command, '--host', 'codex', ...extra], payload(name));
      try {
        mkdirSync(ws);
        mkdirSync(caller);
        mkdirSync(home);
        const monitor = path.join(ws, '.claude', 'monitors', 'capture-watch');
        mkdirSync(monitor, { recursive: true });
        const watched = path.join(ws, 'watched.txt');
        writeFileSync(watched, 'before');
        writeFileSync(
          path.join(monitor, 'MONITOR.md'),
          [
            '---',
            'name: Capture watch',
            'watch:',
            '  type: file-fingerprint',
            '  globs:',
            '    - "watched.txt"',
            `  cwd: ${JSON.stringify(ws)}`,
            '  interval: "1s"',
            'urgency: high',
            '---',
            'Capture delivery',
            '',
          ].join('\n'),
        );
        writeLocalState(ws, { enabled: true, socket, db, reapAfterMs: 60_000 });
        const inputs = names.map(
          (name) =>
            JSON.parse(payload(name).toString('utf8')) as {
              cwd: string;
              session_id: string;
              hook_event_name: string;
            },
        );
        const id = inputs[0]?.session_id;
        expect(id).toBeTruthy();
        for (const [index, input] of inputs.entries()) {
          expect(input.cwd).toBe(ws);
          expect(input.session_id).toBe(id);
          expect(input.hook_event_name).toBe(names[index]);
        }
        hook('session-start', 'SessionStart');
        const until = async (condition: () => boolean, ms: number) => {
          const deadline = Date.now() + ms;
          while (!condition()) {
            if (Date.now() >= deadline)
              throw new Error('Timed out waiting for daemon state');
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        };
        let sessionId = '';
        await until(() => {
          const result = spawnSync(
            process.execPath,
            [cli, 'session', 'list', '--socket', socket, '--format', 'json'],
            { cwd: caller, encoding: 'utf8', timeout: 3000, env: process.env },
          );
          if (result.error) throw result.error;
          if (result.status !== 0) return false;
          const sessions = JSON.parse(result.stdout) as {
            id: string;
            hostSessionId: string;
            adapter: string;
            role: string;
            transportBinding?: unknown;
          }[];
          const session = sessions.find(
            (item) => item.hostSessionId === id && item.adapter === 'codex',
          );
          if (!session) return false;
          expect(session.role).toBe('lead');
          expect(session.transportBinding).toBeUndefined();
          sessionId = session.id;
          return true;
        }, 12_000);
        run([
          'session',
          'open',
          '--host-session-id',
          String(id),
          '--workspace',
          ws,
          '--socket',
          socket,
          '--format',
          'json',
        ]);
        hook('session-start', 'SessionStart');
        const pair = JSON.parse(
          run(['session', 'list', '--socket', socket, '--format', 'json']),
        ) as {
          id: string;
          hostSessionId: string;
          adapter: string;
          status: string;
          hookStatePath: string;
        }[];
        const claude = pair.find(
          (session) =>
            session.hostSessionId === id && session.adapter === 'claude-code',
        );
        if (!claude)
          throw new Error('Expected Claude session with the same host id');
        const codex = pair.find((session) => session.id === sessionId);
        if (!codex) throw new Error('Expected Codex session');
        expect(codex.hookStatePath).not.toBe(claude.hookStatePath);
        run(['hook', 'session-end'], payload('SessionEnd'));
        const afterClaudeEnd = JSON.parse(
          run(['session', 'list', '--socket', socket, '--format', 'json']),
        ) as { id: string; status: string }[];
        expect(
          afterClaudeEnd.find((session) => session.id === claude.id)?.status,
        ).toBe('dormant');
        expect(
          afterClaudeEnd.find((session) => session.id === sessionId)?.status,
        ).toBe('active');
        run([
          'session',
          'open',
          '--host-session-id',
          String(id),
          '--workspace',
          ws,
          '--socket',
          socket,
          '--format',
          'json',
        ]);
        hook('session-start', 'SessionStart');
        await until(() => {
          if (!existsSync(db)) return false;
          const connection = new Database(db, { readonly: true });
          try {
            const row = connection
              .prepare(
                'SELECT last_observation_at FROM monitor_state WHERE monitor_id = ? AND workspace_path = ?',
              )
              .get('capture-watch', ws) as
              | { last_observation_at: unknown }
              | undefined;
            return row?.last_observation_at != null;
          } finally {
            connection.close();
          }
        }, 12_000);
        writeFileSync(watched, 'after');
        const unread = () =>
          JSON.parse(
            run([
              'events',
              'list',
              '--session',
              sessionId,
              '--unread',
              '--format',
              'json',
              '--socket',
              socket,
            ]),
          ) as { id: string; deliveryState: string }[];
        await until(
          () => unread().some((event) => event.deliveryState === 'unread'),
          30_000,
        );
        const event = unread().find((item) => item.deliveryState === 'unread');
        if (!event) throw new Error('Expected unread event');
        const claudeUnread = () =>
          JSON.parse(
            run([
              'events',
              'list',
              '--session',
              claude.id,
              '--unread',
              '--format',
              'json',
              '--socket',
              socket,
            ]),
          ) as { id: string; deliveryState: string }[];
        expect(
          claudeUnread().find((item) => item.id === event.id)?.deliveryState,
        ).toBe('unread');
        const claudeProjectionBefore = JSON.parse(
          readFileSync(claude.hookStatePath, 'utf8'),
        ) as { sessionId: string; unread: unknown };
        expect(claudeProjectionBefore.sessionId).toBe(claude.id);
        for (const name of ['Stop', 'PreCompact', 'PostCompact', 'SessionEnd'])
          expect(hook('deliver', name, ['--lifecycle', 'post-compact'])).toBe(
            '',
          );
        expect(
          unread().find((item) => item.id === event.id)?.deliveryState,
        ).toBe('unread');
        let delivered = '';
        await until(() => {
          delivered = hook('deliver', 'UserPromptSubmit');
          return delivered !== '';
        }, 25_000);
        const output = JSON.parse(delivered) as {
          hookSpecificOutput: {
            hookEventName: string;
            additionalContext: string;
          };
        };
        expect(Object.keys(output)).toEqual(['hookSpecificOutput']);
        expect(Object.keys(output.hookSpecificOutput).sort()).toEqual([
          'additionalContext',
          'hookEventName',
        ]);
        expect(output.hookSpecificOutput.hookEventName).toBe(
          'UserPromptSubmit',
        );
        expect(output.hookSpecificOutput.additionalContext).toContain(
          'Capture delivery',
        );
        expect(
          unread().find((item) => item.id === event.id)?.deliveryState,
        ).toBe('claimed');
        expect(
          claudeUnread().find((item) => item.id === event.id)?.deliveryState,
        ).toBe('unread');
        const claudeProjectionAfter = JSON.parse(
          readFileSync(claude.hookStatePath, 'utf8'),
        ) as { sessionId: string; unread: unknown };
        expect(claudeProjectionAfter.sessionId).toBe(claude.id);
        expect(claudeProjectionAfter.unread).toEqual(
          claudeProjectionBefore.unread,
        );
        const hookCoverageProblems = () => {
          const result = spawnSync(
            process.execPath,
            [
              cli,
              'doctor',
              '--workspace',
              ws,
              '--socket',
              socket,
              '--format',
              'json',
            ],
            {
              cwd: caller,
              encoding: 'utf8',
              timeout: 10_000,
              env: doctorTestEnv(process.env, ['doctor']),
            },
          );
          if (result.error) throw result.error;
          const report = JSON.parse(result.stdout) as {
            transports: { name: string; problems: { code: string }[] }[];
          };
          return (
            report.transports
              .find((transport) => transport.name === 'hook')
              ?.problems.map((problem) => problem.code) ?? []
          );
        };
        expect(hookCoverageProblems()).toContain('hook-lead-uncovered');
        const claudeOutput = JSON.parse(
          run(['hook', 'deliver'], payload('UserPromptSubmit')),
        ) as { hookSpecificOutput: { additionalContext: string } };
        expect(claudeOutput.hookSpecificOutput.additionalContext).toContain(
          'Capture delivery',
        );
        expect(hookCoverageProblems()).not.toContain('hook-lead-uncovered');
        expect(
          claudeUnread().find((item) => item.id === event.id)?.deliveryState,
        ).toBe('claimed');
        hook('session-end', 'SessionEnd');
        const sessions = JSON.parse(
          run(['session', 'list', '--socket', socket, '--format', 'json']),
        ) as { id: string; status: string }[];
        expect(
          sessions.find((session) => session.id === sessionId)?.status,
        ).toBe('dormant');
        expect(
          sessions.find((session) => session.id === claude.id)?.status,
        ).toBe('active');
      } finally {
        if (existsSync(caller))
          spawnSync(
            process.execPath,
            [cli, 'daemon', 'stop', '--socket', socket],
            { cwd: caller, timeout: 5000, env: process.env },
          );
        rmSync(root, { recursive: true, force: true });
      }
    },
    110_000,
  );
});
