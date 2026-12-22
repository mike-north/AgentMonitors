/** Built-CLI output edge cases for `monitor test`, `monitor history` and `post`. */
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'am-output-'));
  env = {
    ...process.env,
    HOME: root,
    XDG_DATA_HOME: path.join(root, 'data'),
    AGENTMONITORS_DB: path.join(root, 'runtime.db'),
    AGENTMONITORS_SOCKET: path.join(root, 'absent.sock'),
  };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function monitor(watch: string): string {
  const dir = path.join(root, '.claude', 'monitors', 'sample');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'MONITOR.md');
  writeFileSync(
    file,
    `---\nname: Sample\nwatch:\n${watch}urgency: normal\n---\nHandle it.\n`,
  );
  return file;
}

const run = (args: string[]) =>
  exec(process.execPath, [cli, ...args], { cwd: root, env });

describe('built CLI output', { timeout: 30_000 }, () => {
  it('reports no body size for an api-poll status-code monitor', async () => {
    const server = createServer((_request, response) => {
      response.end('a body that status-code never reads');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const file = monitor(
        `  type: api-poll\n  url: http://127.0.0.1:${String(port)}/\n  change-detection:\n    strategy: status-code\n`,
      );
      const { stdout } = await run(['monitor', 'test', file]);
      expect(stdout).toContain('HTTP 200');
      expect(stdout).not.toContain('bytes');
    } finally {
      server.close();
    }
  });

  it('prints ISO timestamps for history read without a daemon', async () => {
    writeFileSync(path.join(root, 'watched.txt'), 'a');
    monitor('  type: file-fingerprint\n  globs: ["watched.txt"]\n');
    await run(['daemon', 'once', path.join(root, '.claude', 'monitors')]);

    const { stdout } = await run(['monitor', 'history', '--format', 'text']);

    expect(stdout).toContain('No daemon running');
    expect(stdout).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z {2}/m);
  });

  it.each([
    [['--resurface-after-ms', '100'], '--resurface-after-ms requires'],
    [['--max-resurfaces', '1'], '--max-resurfaces requires'],
  ])('names the option %s that needs --require-ack', async (flags, message) => {
    await expect(
      run(['post', 'hello', '--session', 'any', ...flags]),
    ).rejects.toMatchObject({
      code: 1,
      stderr: `Error: ${message} --require-ack.\n`,
    });
  });

  it('exits quietly when the reader closes the pipe early', async () => {
    writeFileSync(path.join(root, 'watched.txt'), 'a');
    const file = monitor(
      '  type: file-fingerprint\n  globs: ["watched.txt"]\n',
    );
    const child = spawn(process.execPath, [cli, 'monitor', 'test', file], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stdout.destroy();

    const code = await new Promise((resolve) => child.on('close', resolve));

    expect(stderr).toBe('');
    expect(code).toBe(0);
  });
});
