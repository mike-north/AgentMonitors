/** A closed diagnostic pipe must not fail a Codex hook or corrupt stdout. */
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it.each(['malformed', 'normal'] as const)(
  'exits zero with closed stderr for %s input',
  async (kind) => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-stderr-'));
    try {
      const args = [
        path.resolve(__dirname, '../../dist/index.cjs'),
        'hook',
        'deliver',
        '--host',
        'codex',
        '--debug',
      ];
      const child = spawn(process.execPath, args, {
        cwd: workspace,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      const result = new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('hook did not exit'));
        }, 3000);
        child.on('error', reject);
        child.on('exit', (status) => {
          clearTimeout(timer);
          resolve(status);
        });
      });
      const closed = new Promise<void>((resolve) =>
        child.stderr.once('close', resolve),
      );
      child.stderr.destroy();
      await closed;
      child.stdin.end(
        kind === 'malformed'
          ? '{}'
          : JSON.stringify({
              session_id: 'session',
              cwd: workspace,
              hook_event_name: 'UserPromptSubmit',
            }),
      );
      expect(await result).toBe(0);
      expect(stdout).toBe('');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  },
);

// POSIX FIFOs let the parent fill a pipe before the child starts writing.
it.skipIf(process.platform === 'win32').each(['malformed', 'normal'] as const)(
  'exits within budget with full undrained stderr for %s input',
  async (kind) => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'codex-full-stderr-'));
    let fifo = -1;
    try {
      const fifoPath = path.join(workspace, 'stderr');
      expect(spawnSync('mkfifo', [fifoPath]).status).toBe(0);
      fifo = openSync(fifoPath, constants.O_RDWR | constants.O_NONBLOCK);
      const bytes = Buffer.alloc(4096, 'x');
      let filled = 0;
      try {
        for (;;) filled += writeSync(fifo, bytes);
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe('EAGAIN');
      }
      expect(filled).toBeGreaterThan(0);
      const started = performance.now();
      const child = spawn(
        process.execPath,
        [
          path.resolve(__dirname, '../../dist/index.cjs'),
          'hook',
          'deliver',
          '--host',
          'codex',
          '--debug',
        ],
        {
          cwd: workspace,
          stdio: ['pipe', 'pipe', fifo],
        },
      );
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      const result = new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('hook exceeded budget'));
        }, 2700);
        child.on('error', reject);
        child.on('exit', (status) => {
          clearTimeout(timer);
          resolve(status);
        });
      });
      child.stdin.end(
        kind === 'malformed'
          ? '{}'
          : JSON.stringify({
              session_id: 'session',
              cwd: workspace,
              hook_event_name: 'UserPromptSubmit',
            }),
      );
      expect(await result).toBe(0);
      expect(performance.now() - started).toBeLessThan(2700);
      expect(stdout).toBe('');
    } finally {
      if (fifo !== -1) closeSync(fifo);
      rmSync(workspace, { recursive: true, force: true });
    }
  },
);

it('names Codex input in malformed diagnostics including debug output', async () => {
  const child = spawn(
    process.execPath,
    [
      path.resolve(__dirname, '../../dist/index.cjs'),
      'hook',
      'deliver',
      '--host',
      'codex',
      '--debug',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  child.stdin.end('{}');
  expect(await result).toBe(0);
  expect(stderr).toContain('expected a Codex hook JSON payload');
  expect(stderr).toContain('not a Codex hook invocation');
  expect(stderr).not.toContain('Claude Code');
});

it('finishes the SessionStart advisory before exiting', async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'codex-advisory-'));
  try {
    const monitor = path.join(workspace, '.claude/monitors/example');
    mkdirSync(monitor, { recursive: true });
    writeFileSync(path.join(monitor, 'MONITOR.md'), 'invalid monitor');
    const child = spawn(
      process.execPath,
      [
        path.resolve(__dirname, '../../dist/index.cjs'),
        'hook',
        'session-start',
        '--host',
        'codex',
      ],
      { cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    const result = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    child.stdin.end(
      JSON.stringify({
        session_id: 'session',
        cwd: workspace,
        hook_event_name: 'SessionStart',
      }),
    );
    expect(await result).toBe(0);
    const output = JSON.parse(stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(output.hookSpecificOutput.additionalContext).toBeTruthy();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
