/**
 * Numeric options are a CLI admission boundary: malformed input must fail before
 * monitor discovery, daemon contact, or durable state creation. These cases drive
 * the built executable so Commander parsing and output routing are covered too.
 */
import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CLI_PATH = path.resolve(import.meta.dirname, '../../dist/index.cjs');
/** Both ends resolve this short socket name from the test workspace. */
const socketPath = 's.sock';
/** A rejected command must exit unaided within the existing CLI startup budget. */
const EXIT_BUDGET_MS = 15_000;

/** The public ranges and defaults specified in 005, independent of implementation. */
const OPTIONS = [
  {
    command: ['daemon', 'run'],
    flag: '--poll-ms',
    min: 1,
    max: 2147483647,
    default: '30000',
    formats: ['text'],
  },
  {
    command: ['daemon', 'run'],
    flag: '--reap-after-ms',
    min: 0,
    max: 2147483647,
    default: '300000',
    formats: ['text'],
  },
  {
    command: ['verify'],
    flag: '--timeout-ms',
    min: 1,
    max: 2147483647,
    default: undefined,
    formats: ['text', 'json'],
  },
  {
    command: ['monitor', 'explain', 'missing'],
    flag: '--history-limit',
    min: 1,
    max: 1000,
    default: '10',
    formats: ['text', 'toon', 'json'],
  },
  {
    command: ['monitor', 'explain', 'missing'],
    flag: '--event-limit',
    min: 1,
    max: 1000,
    default: '10',
    formats: ['text', 'toon', 'json'],
  },
  {
    command: ['monitor', 'history'],
    flag: '--limit',
    min: 1,
    max: 1000,
    default: '50',
    formats: ['text', 'toon', 'json'],
  },
];

let root: string;
let server: net.Server | undefined;
let connections: number;
/** Requests admitted by the fake peer, used to verify default query limits. */
let requests: unknown[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'am-numeric-'));
  connections = 0;
  requests = [];
  mkdirSync(path.join(root, '.claude'), { recursive: true });
  writeFileSync(
    path.join(root, '.claude/agentmonitors.local.md'),
    '---\nenabled: true\n---\n',
  );
});

/**
 * Bind and unlink the socket relative to the owned workspace. The cwd change
 * covers only the synchronous socket operation, so case execution and runner
 * teardown keep their original cwd even if the operation throws.
 */
function inWorkspace(operation: () => void): void {
  const cwd = process.cwd();
  process.chdir(root);
  try {
    operation();
  } finally {
    process.chdir(cwd);
  }
}

/** Start a peer for cases that need to observe IPC. */
async function startPeer() {
  // A valid reply makes accepted daemon options exit without starting a daemon.
  const peer = net.createServer((socket) => {
    connections += 1;
    // The daemon reads one newline-delimited frame per connection. Decode
    // across chunk boundaries, including a split UTF-8 character.
    socket.setEncoding('utf8');
    let frame = '';
    let received = false;
    socket.on('data', (chunk: string) => {
      if (received) return;
      frame += chunk;
      const newline = frame.indexOf('\n');
      if (newline === -1) return;
      received = true;
      const request: unknown = JSON.parse(frame.slice(0, newline));
      requests.push(request);
      if (typeof request === 'object' && request !== null && 'id' in request) {
        const result =
          'method' in request && request.method === 'monitor.explain'
            ? {
                monitorId: 'missing',
                workspacePath:
                  'params' in request &&
                  typeof request.params === 'object' &&
                  request.params !== null &&
                  'workspacePath' in request.params
                    ? request.params.workspacePath
                    : undefined,
                generatedAt: new Date(0).toISOString(),
                stages: [],
                verdict: { status: 'ok', stage: 'definition', reason: '' },
                observations: [],
                events: [],
                projections: [],
                leadSessions: [],
              }
            : 'method' in request && request.method === 'ping'
              ? { ok: true }
              : [];
        socket.end(`${JSON.stringify({ id: request.id, result })}\n`);
      }
    });
  });
  server = peer;
  await new Promise<void>((resolve, reject) => {
    peer.once('error', reject);
    inWorkspace(() => {
      peer.listen(socketPath, resolve);
    });
  });
}

afterEach(async () => {
  const peer = server;
  server = undefined;
  if (peer) {
    await new Promise<void>((resolve) => {
      inWorkspace(() => {
        peer.close(() => resolve());
      });
    });
  }
});

/** Capture names and regular-file bytes without trying to read the peer socket. */
function filesystemSnapshot() {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).map(
    (name) => {
      const file = path.join(root, name);
      return [
        name,
        statSync(file).isFile() ? readFileSync(file, 'base64') : undefined,
      ];
    },
  );
}

/** Capture both streams until close; kill only this child if it fails to exit. */
async function invoke(args: string[]) {
  return await new Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        XDG_DATA_HOME: path.join(root, 'data'),
        AGENTMONITORS_DB: path.join(root, 'state.db'),
        AGENTMONITORS_SOCKET: socketPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, EXIT_BUDGET_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('bounded numeric CLI options', () => {
  it.each(OPTIONS)(
    'rejects a malformed $flag before a valid repetition',
    async ({ command, flag, min, max, formats }) => {
      writeFileSync(
        path.join(root, '.claude/agentmonitors.local.md'),
        '---\nenabled: true\nclaim-ttl-ms: invalid\n---\n',
      );
      const json = formats.includes('json');
      const before = filesystemSnapshot();
      const result = await invoke([
        ...command,
        flag,
        '1.5',
        flag,
        String(min),
        ...(json ? ['--format', 'json'] : []),
      ]);
      const message = `${flag} must be a whole number from ${String(min)} to ${String(max)} (got "1.5").`;
      expect(result).toEqual({
        code: 1,
        stdout: json ? `${JSON.stringify({ error: message })}\n` : '',
        stderr: json ? '' : `Error: ${message}\n`,
      });
      expect(filesystemSnapshot()).toEqual(before);
    },
  );

  it('reports the first malformed value across timer flags in argument order', async () => {
    const result = await invoke([
      'daemon',
      'run',
      '--reap-after-ms',
      '1.5',
      '--poll-ms',
      '1junk',
    ]);
    expect(result).toEqual({
      code: 1,
      stdout: '',
      stderr:
        'Error: --reap-after-ms must be a whole number from 0 to 2147483647 (got "1.5").\n',
    });
  });

  for (const option of OPTIONS) {
    describe(`${option.command.join(' ')} ${option.flag}`, () => {
      for (const format of option.formats) {
        it.each([
          '1.5',
          '1junk',
          String(option.min - 1),
          String(option.max + 1),
        ])(
          `rejects %s in ${format} before resolving state`,
          async (raw) => {
            await startPeer();
            writeFileSync(
              path.join(root, '.claude/agentmonitors.local.md'),
              '---\nenabled: true\nclaim-ttl-ms: invalid\n---\n',
            );
            const before = filesystemSnapshot();
            const result = await invoke([
              ...option.command,
              option.flag,
              raw,
              ...(option.command[0] === 'daemon' && format === 'text'
                ? []
                : ['--format', format]),
            ]);
            const message = `${option.flag} must be a whole number from ${String(option.min)} to ${String(option.max)} (got ${JSON.stringify(raw)}).`;
            expect(result).toEqual({
              code: 1,
              stdout:
                format === 'json'
                  ? `${JSON.stringify({ error: message })}\n`
                  : '',
              stderr: format === 'json' ? '' : `Error: ${message}\n`,
            });
            expect(connections).toBe(0);
            expect(filesystemSnapshot()).toEqual(before);
          },
          EXIT_BUDGET_MS + 5_000,
        );
      }
      if (option.default !== undefined) {
        it('retains the documented omitted default', async () => {
          const result = await invoke([
            ...option.command.slice(
              0,
              option.command[1] === 'explain' ? 2 : undefined,
            ),
            '--help',
          ]);
          expect(result.code).toBe(0);
          expect(result.stdout.replace(/\s+/g, ' ')).toContain(
            `(default: "${option.default}")`,
          );
          if (option.command[0] === 'daemon') {
            // Numeric validation must preserve the daemon's existing CLI surface.
            expect(result.stdout).not.toContain('--format');
          }
        });
      }
    });
  }

  it.each([
    {
      command: ['monitor', 'explain', 'missing'],
      params: { historyLimit: 10, eventLimit: 10 },
    },
    { command: ['monitor', 'history'], params: { limit: 50 } },
  ])(
    'passes omitted query defaults to the daemon: $command',
    async ({ command, params }) => {
      await startPeer();
      const result = await invoke([
        ...command,
        '--socket',
        socketPath,
        '--format',
        'json',
      ]);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(requests).toEqual([
        expect.objectContaining({ params: expect.objectContaining(params) }),
      ]);
      if (command[1] === 'explain') {
        expect(requests).toEqual([
          expect.objectContaining({
            params: expect.objectContaining({
              workspacePath: realpathSync(root),
            }),
          }),
        ]);
      } else {
        expect(requests[0]).not.toHaveProperty('params.workspacePath');
      }
    },
  );

  it.each([
    ['--reap-after-ms', '0'],
    ['--poll-ms', '2147483647'],
  ])(
    'accepts boundary %s %s and proceeds to daemon availability',
    async (flag, raw) => {
      await startPeer();
      const result = await invoke([
        'daemon',
        'run',
        flag,
        raw,
        '--socket',
        socketPath,
      ]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe(
        `Error: AgentMon daemon is already running at ${socketPath}.\n`,
      );
      expect(connections).toBe(1);
    },
  );
});
