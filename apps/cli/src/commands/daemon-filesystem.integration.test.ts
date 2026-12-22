import { execFileSync, fork, spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, onTestFinished } from 'vitest';
import { callDaemon } from '../daemon-ipc.js';
import { writeLocalState } from '../local-state.js';
import {
  CHANNEL_HEARTBEAT_TTL_MS,
  TRANSPORT_HEARTBEAT_SCHEMA_VERSION,
} from '../transport-heartbeat.js';

const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
const preload = path.join(
  import.meta.dirname,
  'fixtures/daemon-filesystem-stall.cjs',
);

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs: number,
) {
  const deadline = performance.now() + timeoutMs;
  while (!(await condition())) {
    if (performance.now() >= deadline)
      throw new Error(`Timed out waiting for ${description}`);
    await delay(10);
  }
}

function writeMonitor(workspacePath: string, monitorsDir: string) {
  mkdirSync(monitorsDir, { recursive: true });
  writeFileSync(path.join(workspacePath, 'input.txt'), 'initial\n');
  writeFileSync(
    path.join(monitorsDir, 'sample.md'),
    [
      '---',
      'watch:',
      '  type: file-fingerprint',
      '  globs: [input.txt]',
      `  cwd: ${JSON.stringify(workspacePath)}`,
      '  interval: 0s',
      'urgency: normal',
      '---',
      'Read the change.',
      '',
    ].join('\n'),
  );
}

/**
 * The daemon and its descendants that have a thread waiting in a FIFO open,
 * found through Linux procfs (the open has not installed a descriptor yet).
 */
function fifoWaiters(daemonPid: number): number[] {
  const parents = new Map<number, number>();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      parents.set(Number(entry), Number(fields[1]));
    } catch {
      // Exited while listing.
    }
  }
  const tree = new Set([daemonPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, parent] of parents)
      if (tree.has(parent) && !tree.has(pid)) {
        tree.add(pid);
        grew = true;
      }
  }
  return [...tree].filter((pid) => {
    try {
      return readdirSync(`/proc/${pid}/task`).some(
        (task) =>
          readFileSync(`/proc/${pid}/task/${task}/wchan`, 'utf8') ===
          'wait_for_partner',
      );
    } catch {
      return false;
    }
  });
}

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
  // An exited helper reparented to a non-reaping init stays a zombie.
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
  } catch {
    return true;
  }
}

describe.skipIf(process.platform === 'win32')(
  'daemon filesystem isolation',
  () => {
    // A daemon from an earlier release forks the upgraded worker file without
    // the flag and treats any unrequested message as a broken reply.
    it.each([
      ['without', [], [{ ok: true, value: 'directory' }]],
      [
        'with',
        ['--announce-start'],
        [{ started: true }, { ok: true, value: 'directory' }],
      ],
    ])(
      'sends only what was asked %s the start-up flag',
      async (_name, args, expected) => {
        const worker = fork(
          path.join(path.dirname(cli), 'daemon-filesystem-worker.cjs'),
          args,
          {
            execArgv: [],
            env: {},
            serialization: 'advanced',
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          },
        );
        onTestFinished(() => {
          worker.kill('SIGKILL');
        });
        const messages: unknown[] = [];
        const replied = new Promise<void>((resolve) => {
          worker.on('message', (message) => {
            messages.push(message);
            if ('ok' in (message as object)) resolve();
          });
        });
        worker.send({ kind: 'stat', path: import.meta.dirname });
        await replied;
        expect(messages).toEqual(expected);
      },
    );

    it('scans when every helper takes longer than the inactivity limit to start', async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'am-fs-slow-'));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const monitorsDir = path.join(root, 'monitors');
      const socketPath = path.join(root, 'daemon.sock');
      writeMonitor(root, monitorsDir);
      const child = spawn(
        process.execPath,
        [
          '--require',
          path.join(
            import.meta.dirname,
            'fixtures/daemon-filesystem-slow-start.cjs',
          ),
          cli,
          'daemon',
          'run',
          monitorsDir,
          '--workspace',
          root,
          '--socket',
          socketPath,
          '--poll-ms',
          '60000',
          '--reap-after-ms',
          '0',
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            AGENTMONITORS_DB: path.join(root, 'daemon.db'),
          },
          stdio: 'ignore',
        },
      );
      const exited = () => child.exitCode !== null || child.signalCode !== null;
      onTestFinished(async () => {
        if (!exited()) child.kill('SIGKILL');
        await waitFor(exited, 'daemon exit at cleanup', 5_000);
      });
      await waitFor(() => existsSync(socketPath), 'daemon readiness', 10_000);

      const tick = await callDaemon(
        'daemon.tick',
        { monitorsDir, workspacePath: root },
        { socketPath, timeoutMs: 20_000 },
      );

      expect(tick.evaluatedMonitors).toContain('sample');
      expect(tick.erroredObservations).toEqual([]);
    }, 30_000);

    it.each(['scan', 'parse', 'heartbeat'] as const)(
      'keeps scheduled ticks running and exits while %s is stalled in a FIFO open',
      async (kind) => {
        const root = mkdtempSync(path.join(tmpdir(), 'am-fs-'));
        onTestFinished(() => rmSync(root, { recursive: true, force: true }));
        const workspace = path.join(root, 'healthy');
        const monitorsDir = path.join(workspace, 'monitors');
        const otherWorkspace = path.join(root, 'blocked');
        const otherMonitors = path.join(otherWorkspace, 'monitors');
        const dataHome = path.join(root, 'data');
        const socketPath = path.join(root, 'daemon.sock');
        const dbPath = path.join(root, 'daemon.db');
        const marker = path.join(root, 'entered');
        const registry = path.join(dataHome, 'agentmonitors', 'transports');
        const fifo = path.join(root, 'stall.fifo');
        const blockedAlias = path.join(root, 'alias');
        const target =
          kind === 'parse'
            ? path.join(otherMonitors, 'sample.md')
            : kind === 'scan'
              ? otherMonitors
              : blockedAlias;
        writeMonitor(workspace, monitorsDir);
        writeMonitor(otherWorkspace, otherMonitors);
        writeLocalState(workspace, {
          enabled: true,
          socket: socketPath,
          db: dbPath,
        });
        mkdirSync(registry, { mode: 0o700, recursive: true });
        // A genuine FIFO monitor must also be rejected without a writer.
        execFileSync('mkfifo', [
          fifo,
          path.join(monitorsDir, 'fifo-monitor.md'),
        ]);

        const child = spawn(
          process.execPath,
          [
            '--require',
            preload,
            cli,
            'daemon',
            'run',
            monitorsDir,
            '--workspace',
            workspace,
            '--socket',
            socketPath,
            '--poll-ms',
            '50',
            '--reap-after-ms',
            kind === 'heartbeat' ? '60000' : '0',
          ],
          {
            cwd: workspace,
            env: {
              ...process.env,
              XDG_DATA_HOME: dataHome,
              AGENTMONITORS_DB: dbPath,
              AGENTMONITORS_SOCKET: socketPath,
              AM_STALL_KIND: kind,
              AM_STALL_PATH: target,
              AM_STALL_FIFO: fifo,
              AM_STALL_MARKER: marker,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let output = '';
        child.stdout.on('data', (value: Buffer) => {
          output += String(value);
        });
        child.stderr.on('data', (value: Buffer) => {
          output += String(value);
        });
        const exit = new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve, reject) => {
          child.once('error', reject);
          child.once('exit', (code, signal) => resolve({ code, signal }));
        });
        void exit.catch(() => undefined);
        let otherTick: Promise<unknown> | undefined;
        try {
          await waitFor(
            () => output.includes('daemon listening'),
            'daemon readiness',
            5_000,
          );
          // Prime a baseline and prove the real monitor FIFO permits completion.
          await waitFor(
            async () => {
              const tick = await callDaemon(
                'daemon.tick',
                { monitorsDir, workspacePath: workspace },
                { socketPath },
              );
              return tick.evaluatedMonitors.includes('sample');
            },
            'healthy monitor baseline',
            2_000,
          );

          if (kind === 'heartbeat') {
            const now = new Date().toISOString();
            writeFileSync(
              path.join(registry, 'channel-stalled.json'),
              JSON.stringify({
                schemaVersion: TRANSPORT_HEARTBEAT_SCHEMA_VERSION,
                transport: 'channel',
                pid: process.pid,
                cliPath: cli,
                execPath: process.execPath,
                version: '0.0.0',
                home: root,
                dataRoot: dataHome,
                workspacePath: blockedAlias,
                socketPath,
                startedAt: now,
                updatedAt: now,
                ttlMs: CHANNEL_HEARTBEAT_TTL_MS,
              }),
            );
          } else {
            otherTick = callDaemon(
              'daemon.tick',
              { monitorsDir: otherMonitors, workspacePath: otherWorkspace },
              { socketPath },
            ).catch((error: unknown) => error);
          }

          await waitFor(
            () => existsSync(marker) && readFileSync(marker, 'utf8') !== '',
            'blocked lookup',
            5_000,
          );
          const helperPid = Number(readFileSync(marker, 'utf8'));
          expect(helperPid).not.toBe(child.pid);
          const before = output.length;
          writeFileSync(
            path.join(workspace, 'input.txt'),
            'changed while blocked\n',
          );
          await waitFor(
            () => output.slice(before).includes('Emitted 1 event(s)'),
            'scheduled healthy tick',
            650,
          );
          process.kill(helperPid, 0);

          child.kill('SIGTERM');
          await waitFor(
            () => child.exitCode !== null || child.signalCode !== null,
            'daemon exit',
            750,
          );
          expect(await exit).toEqual({ code: 0, signal: null });
          await waitFor(
            () => {
              try {
                process.kill(helperPid, 0);
                return false;
              } catch (error) {
                return (error as NodeJS.ErrnoException).code === 'ESRCH';
              }
            },
            'helper reaping',
            3_000,
          );
        } catch (error) {
          throw new Error(`${String(error)}\n${output}`, { cause: error });
        } finally {
          if (child.exitCode === null && child.signalCode === null)
            child.kill('SIGKILL');
          await exit.catch(() => undefined);
          // Release a fixture left blocked if daemon cleanup regresses.
          try {
            closeSync(
              openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK),
            );
          } catch {
            // The usual case has no reader left to unblock.
          }
          await otherTick;
        }
      },
    );
    // Source observation (#790): the preload sends the read of one matched
    // regular file to a writerless FIFO, so a threadpool thread really blocks.
    // The source itself skips a FIFO its globs match.
    it.skipIf(process.platform !== 'linux')(
      'keeps scheduled ticks running and exits while a file-fingerprint read is stalled in a FIFO open',
      async () => {
        const root = mkdtempSync(path.join(tmpdir(), 'am-fs-'));
        onTestFinished(() => rmSync(root, { recursive: true, force: true }));
        const workspace = path.join(root, 'healthy');
        const monitorsDir = path.join(workspace, 'monitors');
        const otherWorkspace = path.join(root, 'blocked');
        const otherMonitors = path.join(otherWorkspace, 'monitors');
        const socketPath = path.join(root, 'daemon.sock');
        const dbPath = path.join(root, 'daemon.db');
        const fifo = path.join(root, 'stall.fifo');
        const stalledFile = path.join(otherWorkspace, 'stall.txt');
        writeMonitor(workspace, monitorsDir);
        mkdirSync(otherMonitors, { recursive: true });
        execFileSync('mkfifo', [fifo]);
        writeFileSync(stalledFile, 'content\n');
        writeFileSync(
          path.join(otherMonitors, 'sample.md'),
          [
            '---',
            'watch:',
            '  type: file-fingerprint',
            '  globs: [stall.txt]',
            '  interval: 0s',
            'urgency: normal',
            '---',
            'Read the change.',
            '',
          ].join('\n'),
        );
        writeLocalState(workspace, {
          enabled: true,
          socket: socketPath,
          db: dbPath,
        });

        const child = spawn(
          process.execPath,
          [
            '--require',
            preload,
            cli,
            'daemon',
            'run',
            monitorsDir,
            '--workspace',
            workspace,
            '--socket',
            socketPath,
            '--poll-ms',
            '50',
            '--reap-after-ms',
            '0',
          ],
          {
            cwd: workspace,
            env: {
              ...process.env,
              XDG_DATA_HOME: path.join(root, 'data'),
              AGENTMONITORS_DB: dbPath,
              AGENTMONITORS_SOCKET: socketPath,
              AM_STALL_KIND: 'observe',
              AM_STALL_PATH: stalledFile,
              AM_STALL_FIFO: fifo,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let output = '';
        child.stdout.on('data', (value: Buffer) => {
          output += String(value);
        });
        child.stderr.on('data', (value: Buffer) => {
          output += String(value);
        });
        const exit = new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve, reject) => {
          child.once('error', reject);
          child.once('exit', (code, signal) => resolve({ code, signal }));
        });
        void exit.catch(() => undefined);
        let otherTick: Promise<unknown> | undefined;
        try {
          await waitFor(
            () => output.includes('daemon listening'),
            'daemon readiness',
            5_000,
          );
          await waitFor(
            async () => {
              const tick = await callDaemon(
                'daemon.tick',
                { monitorsDir, workspacePath: workspace },
                { socketPath },
              );
              return tick.evaluatedMonitors.includes('sample');
            },
            'healthy monitor baseline',
            2_000,
          );

          otherTick = callDaemon(
            'daemon.tick',
            { monitorsDir: otherMonitors, workspacePath: otherWorkspace },
            { socketPath },
          ).catch((error: unknown) => error);
          let readers: number[] = [];
          await waitFor(
            () => (readers = fifoWaiters(child.pid ?? -1)).length > 0,
            'blocked observation',
            5_000,
          );

          const before = output.length;
          writeFileSync(
            path.join(workspace, 'input.txt'),
            'changed while blocked\n',
          );
          await waitFor(
            () => output.slice(before).includes('Emitted 1 event(s)'),
            'scheduled healthy tick',
            650,
          );

          child.kill('SIGTERM');
          await waitFor(
            () => child.exitCode !== null || child.signalCode !== null,
            'daemon exit',
            750,
          );
          expect(await exit).toEqual({ code: 0, signal: null });
          // The read ran in a helper, which shutdown kills.
          expect(readers).not.toContain(child.pid);
          await waitFor(
            () => readers.every(processGone),
            'helper reaping',
            3_000,
          );
        } catch (error) {
          throw new Error(`${String(error)}\n${output}`, { cause: error });
        } finally {
          if (child.exitCode === null && child.signalCode === null)
            child.kill('SIGKILL');
          // Release a reader left blocked if isolation regresses.
          try {
            closeSync(
              openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK),
            );
          } catch {
            // The usual case has no reader left to unblock.
          }
          await exit.catch(() => undefined);
          await otherTick;
        }
      },
    );
    // A daemon that dies without cleanup (SIGKILL, OOM) cannot retire its
    // helpers. The helper must notice the lost IPC channel and exit even while
    // a threadpool thread is blocked in open(), which keeps process.exit() from
    // completing.
    it.skipIf(process.platform !== 'linux')(
      'stops a helper blocked in a FIFO open when its daemon is SIGKILLed',
      async () => {
        const root = mkdtempSync(path.join(tmpdir(), 'am-fs-'));
        onTestFinished(() => rmSync(root, { recursive: true, force: true }));
        const workspace = path.join(root, 'blocked');
        const monitorsDir = path.join(workspace, 'monitors');
        const socketPath = path.join(root, 'daemon.sock');
        const dbPath = path.join(root, 'daemon.db');
        const fifo = path.join(root, 'stall.fifo');
        const stalledFile = path.join(workspace, 'stall.txt');
        mkdirSync(monitorsDir, { recursive: true });
        execFileSync('mkfifo', [fifo]);
        writeFileSync(stalledFile, 'content\n');
        writeFileSync(
          path.join(monitorsDir, 'sample.md'),
          [
            '---',
            'watch:',
            '  type: file-fingerprint',
            '  globs: [stall.txt]',
            '  interval: 0s',
            'urgency: normal',
            '---',
            'Read the change.',
            '',
          ].join('\n'),
        );
        writeLocalState(workspace, {
          enabled: true,
          socket: socketPath,
          db: dbPath,
        });
        const child = spawn(
          process.execPath,
          [
            '--require',
            preload,
            cli,
            'daemon',
            'run',
            monitorsDir,
            '--workspace',
            workspace,
            '--socket',
            socketPath,
            '--poll-ms',
            '50',
            '--reap-after-ms',
            '0',
          ],
          {
            cwd: workspace,
            env: {
              ...process.env,
              XDG_DATA_HOME: path.join(root, 'data'),
              AGENTMONITORS_DB: dbPath,
              AGENTMONITORS_SOCKET: socketPath,
              AM_STALL_KIND: 'observe',
              AM_STALL_PATH: stalledFile,
              AM_STALL_FIFO: fifo,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let output = '';
        child.stdout.on('data', (value: Buffer) => {
          output += String(value);
        });
        child.stderr.on('data', (value: Buffer) => {
          output += String(value);
        });
        const exit = new Promise<unknown>((resolve, reject) => {
          child.once('error', reject);
          child.once('exit', resolve);
        });
        void exit.catch(() => undefined);
        let readers: number[] = [];
        try {
          await waitFor(
            () => (readers = fifoWaiters(child.pid ?? -1)).length > 0,
            'blocked observation',
            5_000,
          );
          expect(readers).not.toContain(child.pid);
          child.kill('SIGKILL');
          await exit;
          await waitFor(
            () => readers.every(processGone),
            'orphaned helper exit',
            3_000,
          );
        } catch (error) {
          throw new Error(`${String(error)}\n${output}`, { cause: error });
        } finally {
          if (child.exitCode === null && child.signalCode === null)
            child.kill('SIGKILL');
          await exit.catch(() => undefined);
          // Release and stop a helper left blocked if cleanup regresses.
          for (const pid of readers)
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // Already gone.
            }
          try {
            closeSync(
              openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK),
            );
          } catch {
            // No reader left to unblock.
          }
        }
      },
    );
  },
);
