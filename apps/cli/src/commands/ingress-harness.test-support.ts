/**
 * Owned-process harness shared by ingress and terminal-retry acceptance.
 * Commands advance a fixed clock; IPC barriers observe real driver execution.
 * Only child handles created here confer signal authority, and cleanup reaps
 * each child and its process group before releasing its private resources.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentSessionRole, RuntimeTickResult } from '@agentmonitors/core';
import { callDaemon } from '../daemon-ipc.js';
import type {
  DaemonMethod,
  DaemonParams,
  DaemonResult,
} from '../daemon-methods.js';
// @ts-expect-error -- Shared native-JavaScript test utility has no declaration file.
import { waitForOwnedGroupTermination } from '../../../../scripts/owned-test-group.mjs';

/** A mutation probe may select a scratch copy; normal/CI execution uses the built CLI. @internal */
export const cli =
  process.env['INGRESS_TEST_CLI'] ??
  path.resolve(import.meta.dirname, '../../dist/index.cjs');
const preload = path.join(import.meta.dirname, 'fixtures/ingress-preload.mjs');
/** Fixed wall time controls scheduling; parent timeout budgets use its real clock. @internal */
export const epoch = Date.parse('2026-01-01T00:00:02Z');
/** Private instrumentation messages contain original results or observed driver writes. @internal */
export interface Message {
  kind: string;
  [key: string]: unknown;
}
/** Source acquisition path exercised by the fixture. @internal */
export type Source = 'poll' | 'watch';
/** Runtime-owned pacing retained in the source envelope. @internal */
export type Policy = 'immediate' | 'debounce' | 'rollup';
/** Only this direct-child handle confers authority to signal a test daemon. @internal */
export interface Owned {
  child: ChildProcess;
  messages: Message[];
  changed: EventEmitter;
  exit: Promise<void>;
  dead: boolean;
  signal?: NodeJS.Signals | null;
  stopped?: Promise<void>;
  output: string;
}

/** A deadline is a failure bound, never a successful synchronization signal. @internal */
export async function bounded<T>(
  operation: Promise<T>,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} exceeded 10s`));
        }, 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Report every queued refusal, retaining all SQL diagnostics through cleanup.
 * Refusals stay sticky so a caught helper rejection cannot make a scenario pass.
 */
function checkDiagnostics(owned: Owned): void {
  const diagnostics = owned.messages.filter(
    (value) => value.kind === 'unclassified-write',
  );
  if (diagnostics.length) {
    throw new Error(
      diagnostics
        .map((value) => String(value['message'] ?? value['sql']))
        .join('\n'),
    );
  }
}

/** A barrier must consume its acknowledgment before checking earlier diagnostics. */
async function waitMessage(
  owned: Owned,
  predicate: (value: Message) => boolean,
  checkQueuedDiagnostics: boolean,
): Promise<Message> {
  let release: (() => void) | undefined;
  try {
    return await bounded(
      new Promise<Message>((resolve, reject) => {
        const check = () => {
          if (checkQueuedDiagnostics) {
            try {
              checkDiagnostics(owned);
            } catch (error) {
              reject(new Error(String(error), { cause: error }));
              return;
            }
          }
          const index = owned.messages.findIndex(predicate);
          if (index >= 0) {
            const found = owned.messages.splice(index, 1)[0];
            if (found) resolve(found);
          } else if (owned.dead) reject(new Error('Owned daemon exited'));
        };
        release = () => owned.changed.off('change', check);
        owned.changed.on('change', check);
        check();
      }),
      'Instrumentation message',
    );
  } catch (error) {
    throw new Error(
      `${String(error)}\n${owned.output}\n${JSON.stringify(owned.messages)}`,
      { cause: error },
    );
  } finally {
    release?.();
  }
}

/** Consume a previously observed or future message without polling or sleeps. @internal */
export function message(
  owned: Owned,
  predicate: (value: Message) => boolean,
): Promise<Message> {
  return waitMessage(owned, predicate, true);
}

/** Always reap the exact child before unlinking its socket or database. @internal */
export async function stop(owned: Owned): Promise<void> {
  owned.stopped ??= (async () => {
    if (!owned.dead) owned.child.kill('SIGKILL');
    await bounded(owned.exit, 'Owned daemon exit');
  })();
  await owned.stopped;
  // Child close follows the IPC channel drain, including diagnostics sent just
  // before exit. Reaping remains unconditional even when classification fails.
  checkDiagnostics(owned);
}

/** Real loopback HTTP, filesystem, socket, sessions and SQLite all belong to one case. @internal */
export async function fixture(
  source: Source,
  policy: Policy,
  monitor: { urgency?: 'normal' | 'high'; instructions?: string } = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), 'am-ingress-'));
  const socket = path.join(root, 'd.sock');
  const dbPath = path.join(root, 'inbox.db');
  const monitors = path.join(root, 'monitors');
  let body = 'baseline';
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/plain');
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing HTTP address');
  mkdirSync(path.join(monitors, source), { recursive: true });
  const watched = path.join(root, 'watched.txt');
  writeFileSync(watched, body);
  const watchConfig =
    source === 'poll'
      ? `  type: api-poll\n  url: http://127.0.0.1:${String(address.port)}/\n`
      : `  type: file-fingerprint\n  globs: ['watched.txt']\n  cwd: ${JSON.stringify(root)}\n`;
  const notify =
    policy === 'immediate'
      ? ''
      : policy === 'debounce'
        ? 'notify:\n  strategy: debounce\n  settle-for: 2s\n'
        : "notify:\n  strategy: rollup\n  window: '* * * * *'\n";
  writeFileSync(
    path.join(monitors, source, 'MONITOR.md'),
    `---\nname: Ingress\nwatch:\n${watchConfig}  interval: ${source === 'watch' ? '0s' : '1s'}\nurgency: ${monitor.urgency ?? 'normal'}\n${notify}---\n${monitor.instructions ?? 'Handle the change.'}\n`,
  );
  const children: Owned[] = [];
  const rpc = <M extends DaemonMethod>(
    method: M,
    params: DaemonParams<NoInfer<M>>,
  ): Promise<DaemonResult<M>> =>
    callDaemon(method, params, { socketPath: socket, timeoutMs: 10_000 });
  const start = async (now = epoch) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        preload,
        cli,
        'daemon',
        'run',
        monitors,
        '--workspace',
        root,
        '--socket',
        socket,
        '--poll-ms',
        '3600000',
        '--reap-after-ms',
        '0',
      ],
      {
        cwd: root,
        detached: true,
        env: {
          ...process.env,
          HOME: root,
          XDG_DATA_HOME: path.join(root, 'data'),
          NODE_PATH: path.resolve(import.meta.dirname, '../../node_modules'),
          AGENTMONITORS_DB: dbPath,
          AGENTMONITORS_SOCKET: socket,
          INGRESS_TEST_NOW: String(now),
          INGRESS_TEST_WATCH: source === 'watch' ? '1' : '0',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    let resolveExit!: () => void;
    const owned: Owned = {
      child,
      messages: [],
      changed: new EventEmitter(),
      exit: new Promise((resolve) => {
        resolveExit = resolve;
      }),
      dead: false,
      output: '',
    };
    children.push(owned);
    child.on('message', (value: Message) => {
      owned.messages.push(value);
      owned.changed.emit('change');
    });
    child.on('error', (error) => {
      owned.output += error.message;
      owned.dead = true;
      resolveExit();
      owned.changed.emit('change');
    });
    child.on('close', (_code, signal) => {
      owned.signal = signal;
      owned.dead = true;
      resolveExit();
      owned.changed.emit('change');
    });
    for (const stream of [child.stdout, child.stderr])
      stream?.on('data', (chunk: Buffer) => {
        owned.output = (owned.output + chunk.toString()).slice(-65_536);
      });
    await message(owned, (value) => value.kind === 'tick');
    if (source === 'watch')
      await message(owned, (value) => value.kind === 'watch-idle');
    return owned;
  };
  const control = async (owned: Owned, command: Record<string, unknown>) => {
    owned.child.send(command);
    await waitMessage(owned, (value) => value.kind === 'controlled', false);
    checkDiagnostics(owned);
  };
  const tick = async (
    owned: Owned,
    now: number,
  ): Promise<RuntimeTickResult> => {
    await control(owned, { now });
    // callDaemon has no close rejection; the owned exit bounds an abruptly closed request.
    const result = await bounded(
      Promise.race([
        rpc('daemon.tick', {
          monitorsDir: monitors,
          workspacePath: root,
        }),
        owned.exit.then(() => {
          throw new Error('Owned daemon exited during tick');
        }),
      ]),
      'Daemon tick',
    );
    // Socket completion and child IPC are separate channels. A fresh control
    // acknowledgment orders every diagnostic emitted before the completed tick.
    await control(owned, {});
    return result;
  };
  const open = (name: string, role: AgentSessionRole = 'lead') =>
    rpc('session.open', {
      adapter: 'claude-code',
      hostSessionId: name,
      role,
      agentIdentity: 'ingress-test',
      hookStatePath: path.join(root, `${name}.json`),
      workspacePath: root,
    });
  let round = 0;
  const observeFile = async (
    owned: Owned,
    now: number,
    flush: boolean,
    expected?: string,
  ) => {
    const currentRound = ++round;
    await control(owned, { now, flush, round: currentRound });
    // Native callbacks may arrive between truncate and write on Linux. One
    // round represents a completed input, with completion ordered by IPC;
    // flush-only rounds never manufacture another filesystem transition.
    if (!flush) writeFileSync(watched, body);
    await control(owned, { writtenRound: currentRound });
    const result = await message(
      owned,
      (value) =>
        value.kind === 'watch-error' ||
        (value.kind === 'watch-idle' &&
          value['round'] === currentRound &&
          (expected === undefined ||
            (Array.isArray(value['snapshots']) &&
              value['snapshots'].includes(expected)))),
    );
    // watch-idle/watch-error is consumed before the final IPC drain, so queued
    // diagnostics cannot hide behind the last successful watcher notification.
    await control(owned, {});
    return result;
  };
  const change = async (owned: Owned, value: string, now: number) => {
    body = value;
    if (source === 'poll') return tick(owned, now);
    return observeFile(owned, now, false, value);
  };
  const flush = (owned: Owned, now: number) =>
    source === 'poll' ? tick(owned, now) : observeFile(owned, now, true);
  return {
    root,
    socket,
    monitorId: source,
    objectKey:
      source === 'poll' ? `http://127.0.0.1:${String(address.port)}/` : watched,
    dbPath,
    rpc,
    start,
    control,
    tick,
    change,
    flush,
    open,
    // Supply an existing scenario failure so cleanup reports both causes.
    cleanup: async (failure?: { error: unknown }) => {
      const stopped = await Promise.allSettled(children.map(stop));
      // Direct exit is enough to restart; group confirmation is required before
      // unlinking fixtures. Check the two exclusively owned groups concurrently.
      const groups = await Promise.allSettled(
        children.map(async (owned) => {
          if (owned.child.pid && process.platform !== 'win32') {
            // Shared native-JS helper has no declaration surface; its process
            // ownership and deadline contract is covered by the script suite.
            // eslint-disable-next-line @typescript-eslint/no-unsafe-call
            await waitForOwnedGroupTermination(
              owned.child.pid,
              Date.now() + 5_000,
            );
          }
        }),
      );
      server.closeAllConnections();
      await bounded(
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        }),
        'HTTP close',
      );
      const failures = [...stopped, ...groups].filter(
        (result) => result.status === 'rejected',
      );
      // Reporters traverse cause chains but may omit AggregateError.errors.
      // Keep the original scenario and its nested assertion stacks renderable.
      if (failures.length)
        throw new AggregateError(
          [
            ...(failure ? [failure.error] : []),
            ...failures.map((result): unknown => result.reason),
          ],
          [
            'Owned process cleanup failed; fixture retained',
            ...(failure ? [String(failure.error)] : []),
            ...failures.map((result) => String(result.reason)),
          ].join('\n'),
          failure ? { cause: failure.error } : undefined,
        );
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** How many scenarios run at once: each owns its database, socket and daemon. */
const SCENARIO_CONCURRENCY = 5;

/**
 * Run `scenario` with a kill and with a fault at each write point, a few at a
 * time. After a failure no new scenario starts, and it is thrown once those in
 * progress have cleaned up.
 */
export async function interruptEach(
  points: readonly string[],
  scenario: (point: string, mode: 'kill' | 'fault') => Promise<void>,
): Promise<void> {
  const waiting = points.flatMap((point) =>
    (['kill', 'fault'] as const).map((mode) => ({ point, mode })),
  );
  const failures: unknown[] = [];
  const work = async () => {
    while (failures.length === 0) {
      const next = waiting.shift();
      if (!next) return;
      try {
        await scenario(next.point, next.mode);
      } catch (error) {
        failures.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: SCENARIO_CONCURRENCY }, work));
  if (failures.length > 0) throw failures[0];
}
