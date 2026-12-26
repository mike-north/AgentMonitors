/**
 * Wiring a host by hand, without the plugin, fails loudly instead of silently
 * (issue #908). Every case drives the built CLI with the real stdin payloads.
 *
 * @see ../../../../docs/specs/005-cli-reference.md §9.2, §10.4–§10.5, §12.1
 */
import { execFile } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/** Nx completes the package build before this suite consumes the shared bundle. */
const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'am-wire-')));
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        key !== 'AGENTMONITORS_DB' &&
        key !== 'AGENTMONITORS_SOCKET' &&
        key !== 'CLAUDE_PROJECT_DIR',
    ),
  );
  env = { ...inherited, HOME: root, XDG_DATA_HOME: path.join(root, 'data') };
});

afterEach(async () => {
  // A no-op failure when the case started no daemon.
  await agentmonitors(['daemon', 'stop']);
  rmSync(root, { recursive: true, force: true });
});

function agentmonitors(
  args: string[],
  input = '',
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [cli, ...args],
      { cwd: root, env, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const code = error ? error.code : 0;
        resolve({
          stdout,
          stderr,
          exitCode: typeof code === 'number' ? code : 1,
        });
      },
    );
    child.stdin?.end(input);
  });
}

async function succeed(args: string[], input?: string) {
  const result = await agentmonitors(args, input);
  expect(result.exitCode, result.stderr).toBe(0);
  return result;
}

const localState = () =>
  readFileSync(path.join(root, '.claude', 'agentmonitors.local.md'), 'utf8');

const openSession = async () =>
  (
    await succeed([
      'session',
      'open',
      '--host-session-id',
      'h1',
      '--format',
      'id',
    ])
  ).stdout.trim();

const deliver = () =>
  succeed(
    ['hook', 'deliver', '--debug'],
    JSON.stringify({
      session_id: 'h1',
      cwd: root,
      hook_event_name: 'UserPromptSubmit',
    }),
  );

describe('manual host wiring', () => {
  beforeEach(async () => {
    mkdirSync(path.join(root, '.claude', 'monitors'), { recursive: true });
    await succeed(['init', '--enable-only']);
  });

  it('`daemon run --detach` records the socket that `hook deliver` reads', async () => {
    const started = await succeed(['daemon', 'run', '--detach']);
    const socket = /socket: (.+)/.exec(started.stdout)?.[1];
    expect(localState()).toContain(`socket: ${socket ?? '<missing>'}\n`);

    const sessionId = await openSession();
    const delivered = await deliver();
    expect(delivered.stderr).toContain(`resolved session ${sessionId}`);
    expect(delivered.stderr).not.toContain('no per-workspace socket');
  });

  it('the advised command also works when the daemon is already running', async () => {
    await succeed(['daemon', 'run', '--detach']);
    // As a foreground `daemon run` leaves it: serving, but nothing recorded.
    writeFileSync(
      path.join(root, '.claude', 'agentmonitors.local.md'),
      '---\nenabled: true\n---\n',
    );
    expect((await deliver()).stderr).toContain(
      'Run `agentmonitors daemon run --detach`',
    );

    const again = await agentmonitors(['daemon', 'run', '--detach']);
    expect(again.exitCode).toBe(1);
    expect(again.stderr).toContain('Recorded that socket');
    expect((await deliver()).stderr).not.toContain('no per-workspace socket');
  });

  it('a daemon on another --socket is not recorded beside one on the derived socket', async () => {
    await succeed(['daemon', 'run', '--detach']);
    // As a foreground `daemon run` leaves it: serving, but nothing recorded.
    const unrecorded = '---\nenabled: true\n---\n';
    writeFileSync(
      path.join(root, '.claude', 'agentmonitors.local.md'),
      unrecorded,
    );
    const other = path.join(root, 'other.sock');
    try {
      await succeed(['daemon', 'run', '--detach', '--socket', other]);
      expect(localState()).toBe(unrecorded);
    } finally {
      await agentmonitors(['daemon', 'stop', '--socket', other]);
    }
  });

  it('a TCP port given as --socket is not recorded', async () => {
    const before = localState();
    const server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = String((server.address() as AddressInfo).port);
    await new Promise((resolve) => server.close(resolve));
    try {
      await succeed(['daemon', 'run', '--detach', '--socket', port]);
      expect(localState()).toBe(before);
    } finally {
      await agentmonitors(['daemon', 'stop', '--socket', port]);
    }
  });

  it('a daemon on another --socket does not replace the recorded one', async () => {
    await succeed(['daemon', 'run', '--detach']);
    const recorded = localState();
    const other = path.join(root, 'other.sock');
    try {
      await succeed(['daemon', 'run', '--detach', '--socket', other]);
      expect(localState()).toBe(recorded);
    } finally {
      await agentmonitors(['daemon', 'stop', '--socket', other]);
    }
  });

  it.each(['AGENTMONITORS_SOCKET', 'AGENTMONITORS_DB'])(
    'records nothing under an %s override',
    async (name) => {
      const before = localState();
      env[name] = path.join(root, 'override');
      try {
        await succeed(['daemon', 'run', '--detach']);
        expect(localState()).toBe(before);
        const again = await agentmonitors(['daemon', 'run', '--detach']);
        expect(again.stderr).not.toContain('Recorded that socket');
        expect(localState()).toBe(before);
      } finally {
        await agentmonitors(['daemon', 'stop']);
        env[name] = undefined;
      }
    },
  );

  it("records under an AGENTMONITORS_DB naming the workspace's own database", async () => {
    await succeed(['daemon', 'run', '--detach']);
    const db = /db: (.+)/.exec(localState())?.[1];
    await succeed(['daemon', 'stop']);
    writeFileSync(
      path.join(root, '.claude', 'agentmonitors.local.md'),
      '---\nenabled: true\n---\n',
    );
    env['AGENTMONITORS_DB'] = db;
    await succeed(['daemon', 'run', '--detach']);
    expect(localState()).toContain(`db: ${db ?? '<missing>'}\n`);
  });

  it('`hook claim` rejects unknown ids and names the AgentMon id for a host id', async () => {
    await succeed(['daemon', 'run', '--detach']);
    const sessionId = await openSession();
    const claim = (id: string) =>
      agentmonitors([
        'hook',
        'claim',
        '--session',
        id,
        '--lifecycle',
        'turn-idle',
        '--format',
        'text',
      ]);

    const unknown = await claim('bogus');
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stdout).toBe('');
    expect(unknown.stderr).toContain('Session not found: bogus');
    expect(unknown.stderr).toContain('agentmonitors session list');

    const host = await claim('h1');
    expect(host.exitCode).toBe(1);
    expect(host.stderr).toContain('Session not found: h1');
    expect(host.stderr).toContain(
      `--session takes the AgentMon session id: ${sessionId}`,
    );

    expect((await claim(sessionId)).exitCode).toBe(0);
  });

  it('`events list` and `session close` point to `session list`', async () => {
    const list = await agentmonitors([
      'events',
      'list',
      '--session',
      'bogus',
      '--format',
      'json',
    ]);
    expect(list.exitCode).toBe(1);
    expect(JSON.parse(list.stdout)).toEqual({
      error: 'Session not found: bogus',
      hint: expect.stringContaining('agentmonitors session list') as string,
    });
    const close = await agentmonitors(['session', 'close', 'bogus']);
    expect(close.exitCode).toBe(1);
    expect(close.stderr).toContain('Session not found: bogus\nHint: ');
  });
});

describe.each([
  ['session', 'start'],
  ['session', 'end'],
  ['hook', 'session-start'],
  ['hook', 'session-end'],
])('%s %s with a missing or unreadable payload', (...command) => {
  it.each(['', '{}', '{"sessionId":"x"}', 'not json'])(
    'warns on stderr only and exits 0 for %j',
    async (input) => {
      const result = await agentmonitors(command, input);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr.trim().split('\n')).toEqual([
        expect.stringContaining('no session_id in the stdin payload') as string,
      ]);
    },
  );
});

describe('hook help', () => {
  it.each(['start', 'end'])(
    '`session %s --help` documents the stdin payload',
    async (verb) => {
      const { stdout } = await succeed(['session', verb, '--help']);
      expect(stdout).toContain('from stdin');
      expect(stdout).toContain('"session_id":"h1"');
    },
  );

  it.each(['session-start', 'session-end', 'pre-compact', 'post-compact'])(
    '`hook %s` has a description',
    async (name) => {
      const { stdout } = await succeed(['hook', name, '--help']);
      // Usage, blank, description, blank, options.
      expect(stdout.split('\n')[2]).toMatch(/\w/);
      expect(stdout.split('\n')[2]).not.toMatch(/^Options:/);
    },
  );
});
