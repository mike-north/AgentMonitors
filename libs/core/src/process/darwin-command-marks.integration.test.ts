/**
 * Kernel ownership evidence must never confuse diagnostic arguments with envp.
 * The runner bounds these cases without imposing separate deadlines on kernel reads.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { readCommandMarks } from './command-process-marks.js';
import { CommandProcessJournal } from './command-process-journal.js';
import { withDarwinCommandMarkReader } from './darwin-command-marks.js';

// Real kernel reads must not turn scheduling delays into ownership uncertainty.
vi.mock(import('./darwin-command-marks.js'), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    withDarwinCommandMarkReader: <T>(
      operation: () => Promise<T>,
      tokens: Parameters<typeof original.withDarwinCommandMarkReader>[1] = [],
    ) =>
      original.withDarwinCommandMarkReader(operation, tokens, {
        timeoutMs: null,
      }),
  };
});

// Exercise the real process-table reader without its subprocess deadline.
vi.mock(import('./process-table.js'), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    readProcessTable: (platform: NodeJS.Platform = process.platform) =>
      platform === 'darwin'
        ? original.readDarwinProcessTable({ timeoutMs: null })
        : original.readProcessTable(platform),
  };
});

// Use native boot and terminal evidence even if sysctl or ps responds slowly.
vi.mock(import('./command-process-marks.js'), async (importOriginal) => {
  const original = await importOriginal();
  const options = { timeoutMs: null };
  return {
    ...original,
    readBootIdentity: () => original.readBootIdentity(options),
    readCommandTerminal: (
      record: Parameters<typeof original.readCommandTerminal>[0],
    ) => original.readCommandTerminal(record, options),
    readDarwinCommandTerminals: (
      records: Parameters<typeof original.readDarwinCommandTerminals>[0],
    ) => original.readDarwinCommandTerminals(records, options),
  };
});

const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }
});

it.skipIf(process.platform !== 'darwin').each([false, true])(
  'reads only envp with Homebrew absent and abstains on empty argv (%s)',
  async (emptyArgument) => {
    const nonce = '00000000-0000-4000-8000-000000000618';
    const pids: number[] = [];
    for (const marked of [false, true]) {
      const env = { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
      delete env['AGENTMONITORS_COMMAND_LIFE'];
      if (marked) env['AGENTMONITORS_COMMAND_LIFE'] = nonce;
      const child = spawn(
        process.execPath,
        [
          '-e',
          'setInterval(()=>{},1000);process.send("ready")',
          ...(emptyArgument ? [''] : []),
          `AGENTMONITORS_COMMAND_LIFE=${nonce}`,
        ],
        {
          cwd: process.env.TMPDIR,
          env,
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        },
      );
      children.push(child);
      await once(child, 'message');
      if (child.pid === undefined) throw new Error('Missing owned fixture PID');
      pids.push(child.pid);
    }
    const original = process.env.PATH;
    process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
    try {
      const reading = await withDarwinCommandMarkReader(() =>
        readCommandMarks(pids),
      );
      expect(reading.supported).toBe(true);
      if (!reading.supported) throw new Error(reading.reason);
      expect([...reading.marks]).toEqual(
        emptyArgument ? [] : [[pids[1], nonce]],
      );
      expect(reading.unreadable).toEqual(emptyArgument ? pids : []);
    } finally {
      process.env.PATH = original;
    }
  },
  30_000,
);

it.skipIf(process.platform !== 'darwin').each(['retitled', 'empty-argv0'])(
  'accounts for a real %s marked worker as owned or explicitly unreadable',
  async (layout) => {
    const root = mkdtempSync(path.join(tmpdir(), 'title-'));
    const db = path.join(root, 'db');
    const journal = CommandProcessJournal.open(db, root);
    try {
      const env = await journal.environment();
      const child = spawn(
        process.execPath,
        [
          '-e',
          `${layout === 'retitled' ? 'process.title="worker";' : ''}setInterval(()=>{},1000);process.send("ready")`,
        ],
        {
          cwd: root,
          ...(layout === 'empty-argv0' ? { argv0: '' } : {}),
          detached: true,
          // A skipped empty argv[0] must not consume the ownership entry as argv.
          env: { ...env, ...process.env, ...env },
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        },
      );
      children.push(child);
      await once(child, 'message');
      if (child.pid === undefined) throw new Error('Missing owned fixture PID');
      const reading = await withDarwinCommandMarkReader(() =>
        readCommandMarks([child.pid]),
      );
      expect(reading.supported).toBe(true);
      if (!reading.supported) throw new Error(reading.reason);
      expect(
        reading.marks.get(child.pid) === env['AGENTMONITORS_COMMAND_LIFE'] ||
          reading.unreadable?.includes(child.pid),
      ).toBe(true);
      // Deliberately omit numeric hints: discovery itself must retain uncertainty
      // rather than silently losing a worker with an ambiguous argv layout.
      const sql = new Database(`${db}.commands.sqlite`);
      try {
        sql.prepare('UPDATE command_lives SET owner=?').run(
          JSON.stringify({
            pid: 2147483647,
            pgid: 2147483647,
            startTime: 'dead',
          }),
        );
      } finally {
        sql.close();
      }
      const restarted = CommandProcessJournal.open(db, root);
      const kill = vi.spyOn(process, 'kill');
      try {
        const receipt = await restarted.sweep();
        expect(receipt.outcomes).toContainEqual(
          expect.objectContaining({
            pid: child.pid,
            ...(reading.marks.has(child.pid)
              ? { status: 'reaped' }
              : {
                  status: 'abstained',
                  reason: expect.stringMatching(/environment|ownership/i),
                }),
          }),
        );
        // A detached fixture is also the leader of its own process group.
        if (!reading.marks.has(child.pid)) {
          expect(kill.mock.calls.map(([id]) => Math.abs(id))).not.toContain(
            child.pid,
          );
        }
      } finally {
        kill.mockRestore();
        restarted.close();
      }
    } finally {
      journal.close();
    }
  },
  30_000,
);

/** Every executable-path residue must retain ownership through durable restart discovery. */
it.skipIf(process.platform !== 'darwin')(
  'reaps aligned native paths at every residue and abstains on empty argv0',
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'align-'));
    const db = path.join(root, 'db');
    const journal = CommandProcessJournal.open(db, root);
    try {
      const life = await journal.environment();
      const executables = Array.from({ length: 8 }, (_, residue) => {
        const executable = path.join(root, 'n' + 'x'.repeat(residue));
        copyFileSync(process.execPath, executable);
        return executable;
      });
      // Each child's startup can overlap with the others under the runner's budget.
      const fixtures = await Promise.all(
        executables.flatMap((executable) =>
          [false, true].map(async (emptyFirst) => {
            const child = spawn(
              executable,
              ['-e', 'setInterval(()=>{},1000);process.send("ready")'],
              {
                cwd: root,
                argv0: emptyFirst ? '' : executable,
                detached: true,
                env: { ...life, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
                stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
              },
            );
            children.push(child);
            await once(child, 'message');
            if (child.pid === undefined) {
              throw new Error('Missing aligned fixture PID');
            }
            return { pid: child.pid, emptyFirst };
          }),
        ),
      );
      const ordinary = fixtures
        .filter((child) => !child.emptyFirst)
        .map((child) => child.pid);
      const empty = fixtures
        .filter((child) => child.emptyFirst)
        .map((child) => child.pid);
      const reading = await withDarwinCommandMarkReader(() =>
        readCommandMarks([...ordinary, ...empty]),
      );
      expect(reading.supported).toBe(true);
      if (!reading.supported) throw new Error(reading.reason);
      expect([...reading.marks.keys()].sort()).toEqual([...ordinary].sort());
      expect(reading.unreadable?.sort()).toEqual([...empty].sort());
      const sql = new Database(`${db}.commands.sqlite`);
      try {
        sql.prepare('UPDATE command_lives SET owner=?').run(
          JSON.stringify({
            pid: 2147483647,
            pgid: 2147483647,
            startTime: 'dead',
          }),
        );
      } finally {
        sql.close();
      }
      const restarted = CommandProcessJournal.open(db, root);
      const kill = vi.spyOn(process, 'kill');
      try {
        const receipt = await restarted.sweep();
        const signalTargets = kill.mock.calls.map(([id]) => Math.abs(id));
        for (const pid of ordinary)
          expect(receipt.outcomes).toContainEqual(
            expect.objectContaining({ pid, status: 'reaped' }),
          );
        for (const pid of empty) {
          expect(receipt.outcomes).toContainEqual(
            expect.objectContaining({
              pid,
              status: 'abstained',
              reason: expect.stringMatching(/environment|ownership/i),
            }),
          );
          expect(signalTargets).not.toContain(pid);
        }
      } finally {
        kill.mockRestore();
        restarted.close();
      }
    } finally {
      journal.close();
    }
  },
  120_000,
);
