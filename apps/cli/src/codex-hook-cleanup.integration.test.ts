/** The built CLI joins known-reservation cleanup before its hard exit. */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { writeLocalState } from './local-state.js';

it.each([false, true])(
  'sends release after stalled stdout; stalled release=%s',
  async (stallRelease) => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-cleanup-'));
    try {
      const requests = path.join(root, 'requests');
      writeLocalState(root, {
        enabled: true,
        socket: path.join(root, 'socket'),
      });
      const started = performance.now();
      const child = spawn(
        process.execPath,
        [
          '--require',
          path.join(__dirname, 'fixtures/codex-release-peer.cjs'),
          path.resolve(__dirname, '../dist/index.cjs'),
          'hook',
          'deliver',
          '--host',
          'codex',
          '--debug',
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            XDG_DATA_HOME: root,
            CODEX_TEST_REQUESTS: requests,
            CODEX_TEST_STALL_RELEASE: stallRelease ? '1' : '0',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const result = new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('hook exceeded cleanup cutoff'));
        }, 2800);
        child.on('error', reject);
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      child.stdin.end(
        JSON.stringify({
          session_id: 'host',
          cwd: root,
          hook_event_name: 'SessionStart',
        }),
      );
      expect(await result).toBe(0);
      expect(performance.now() - started).toBeLessThan(2800);
      expect(stdout).toBe('');
      let methods: string[];
      try {
        methods = readFileSync(requests, 'utf8').trim().split('\n');
      } catch {
        throw new Error(`No daemon requests: ${stderr}`);
      }
      expect(methods).toContain('hook.reserve');
      expect(methods).toContain('hook.preview');
      expect(methods).toContain('stdout.write');
      expect(methods).toContain('hook.release');
      expect(methods.indexOf('hook.preview')).toBeLessThan(
        methods.indexOf('stdout.write'),
      );
      expect(methods.indexOf('stdout.write')).toBeLessThan(
        methods.indexOf('hook.release'),
      );
      if (stallRelease) expect(methods).not.toContain('release.reply');
      else expect(methods).toContain('release.reply');
      expect(methods).not.toContain('hook.commit');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  7000,
);

it.each(['unsent', 'connect-error', 'reply-lost'] as const)(
  'handles a %s commit after a successful stdout write',
  async (mode) => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-commit-'));
    try {
      const requests = path.join(root, 'requests');
      writeLocalState(root, {
        enabled: true,
        socket: path.join(root, 'socket'),
      });
      const started = performance.now();
      const child = spawn(
        process.execPath,
        [
          '--require',
          path.join(__dirname, 'fixtures/codex-release-peer.cjs'),
          path.resolve(__dirname, '../dist/index.cjs'),
          'hook',
          'deliver',
          '--host',
          'codex',
          '--debug',
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            XDG_DATA_HOME: root,
            CODEX_TEST_REQUESTS: requests,
            CODEX_TEST_COMMIT_MODE: mode,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const result = new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('hook exceeded cleanup cutoff'));
        }, 2800);
        child.on('error', reject);
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      child.stdin.end(
        JSON.stringify({
          session_id: 'host',
          cwd: root,
          hook_event_name: 'SessionStart',
        }),
      );
      expect(await result).toBe(0);
      expect(performance.now() - started).toBeLessThan(2800);
      expect(
        JSON.parse(stdout).hookSpecificOutput.additionalContext,
      ).toBeTruthy();
      const methods = readFileSync(requests, 'utf8').trim().split('\n');
      expect(methods).toContain('hook.reserve');
      expect(methods).toContain('hook.preview');
      expect(methods).toContain('stdout.write');
      const fault = `commit.fault.${mode}`;
      expect(methods).toContain(fault);
      expect(methods.indexOf('hook.preview')).toBeLessThan(
        methods.indexOf('stdout.write'),
      );
      expect(methods.indexOf('stdout.write')).toBeLessThan(
        methods.indexOf(fault),
      );
      if (mode !== 'reply-lost') {
        expect(stderr).toContain('commit was not sent');
        expect(methods).not.toContain('hook.commit');
        expect(methods).toContain('hook.release');
        expect(methods).toContain('release.reply');
        expect(methods.indexOf(fault)).toBeLessThan(
          methods.indexOf('hook.release'),
        );
      } else {
        expect(stderr).toContain(
          'commit was sent; no successful reply was confirmed',
        );
        expect(methods).toContain('hook.commit');
        expect(methods).not.toContain('hook.release');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  7000,
);
