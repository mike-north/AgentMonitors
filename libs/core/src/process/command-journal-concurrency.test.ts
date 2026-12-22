/** Interleavings of a restart sweep with another daemon writing the same journal (008 §4.2). */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandProcessJournal } from './command-process-journal.js';
import {
  readBootIdentity,
  readCommandMarks,
  readCommandTerminal,
  readDarwinCommandTerminals,
} from './command-process-marks.js';
import {
  readProcessTable,
  type ProcessIdentityRecord,
} from './process-table.js';

vi.mock('./process-table.js', () => ({ readProcessTable: vi.fn() }));
vi.mock('./command-process-marks.js', () => ({
  COMMAND_LIFE_ENV: 'AGENTMONITORS_COMMAND_LIFE',
  readBootIdentity: vi.fn(),
  readCommandMarks: vi.fn(),
  readCommandTerminal: vi.fn(),
  readDarwinCommandTerminals: vi.fn(),
}));

const staleLife = 'f041e328-b14f-4a2f-8766-9e73a34aafc7';
const lateLife = '0b7a1a52-5e0c-4c1c-9d0a-3f1f0f6f2a11';
const deadOwner = identity(1);
const lateOwner = identity(100);
const worker = identity(200);

// Fixture identities never collide with this process, which is always protected.
function identity(offset: number, group = offset): ProcessIdentityRecord {
  return {
    pid: process.pid + offset,
    pgid: process.pid + group,
    startTime: `start-${String(offset)}`,
  };
}

let workspace: string;
let filename: string;
let kill: ReturnType<typeof vi.spyOn>;
const connections: { close(): unknown }[] = [];
// Resolve the native binding before a test simulates another platform.
new Database(':memory:').close();

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), 'am-journal-race-'));
  filename = path.join(workspace, 'state.db');
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  vi.mocked(readBootIdentity).mockResolvedValue('boot');
  vi.mocked(readCommandTerminal).mockResolvedValue('terminated');
  vi.mocked(readDarwinCommandTerminals).mockImplementation(
    async (records) =>
      new Map(records.map(({ pid }) => [pid, 'terminated' as const])),
  );
  host([]);
});
afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
  rmSync(workspace, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** Every process in `marked` carries the stale life's mark. */
function host(
  processes: readonly ProcessIdentityRecord[],
  marked: readonly ProcessIdentityRecord[] = processes,
  beforeMarks: (read: number) => void | Promise<void> = () => undefined,
): void {
  let reads = 0;
  vi.mocked(readProcessTable).mockImplementation(async () => ({
    supported: true,
    processes: [...processes],
  }));
  vi.mocked(readCommandMarks).mockImplementation(async (pids) => {
    await beforeMarks(++reads);
    return {
      supported: true,
      marks: new Map(
        marked
          .filter(({ pid }) => pids.includes(pid))
          .map(({ pid }) => [pid, staleLife]),
      ),
    };
  });
}

function openJournal(): CommandProcessJournal {
  const journal = CommandProcessJournal.open(filename, workspace);
  connections.push(journal);
  return journal;
}

type Store = 'workspace' | 'legacy';

/** A second connection to the journal, as another daemon would hold. */
function openStore(store: Store): Database.Database {
  const db = new Database(
    store === 'workspace' ? filename : `${filename}.commands.sqlite`,
    { timeout: 0 },
  );
  connections.push(db);
  if (store === 'legacy')
    db.exec(`
      CREATE TABLE command_lives (life TEXT PRIMARY KEY, workspace TEXT NOT NULL, boot TEXT NOT NULL, owner TEXT NOT NULL, vnode TEXT);
      CREATE TABLE command_pids (life TEXT NOT NULL, pid INTEGER NOT NULL, PRIMARY KEY (life, pid));
      CREATE TABLE restart_sweeps (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, result TEXT NOT NULL);
    `);
  return db;
}

function admit(
  db: Database.Database,
  life: string,
  owner: ProcessIdentityRecord | null,
): void {
  db.prepare(
    'INSERT INTO command_lives(life,workspace,boot,owner) VALUES(?,?,?,?)',
  ).run(life, workspace, 'boot', JSON.stringify(owner));
}

const lives = (db: Database.Database): unknown[] =>
  db.prepare('SELECT life FROM command_lives').pluck().all();
const hints = (db: Database.Database): unknown[] =>
  db.prepare('SELECT life, pid FROM command_pids').all();

describe.each(['workspace', 'legacy'] as const)('%s journal', (store) => {
  it.each([
    ['linux', 'single', [lateOwner]],
    ['linux', 'batch', [lateOwner, worker]],
    ['darwin', 'batch', [lateOwner, worker]],
  ] as const)(
    'never signals an owner admitted after the snapshot (%s %s)',
    async (platform, _path, processes) => {
      const sweeper = openJournal();
      const db = openStore(store);
      admit(db, staleLife, deadOwner);
      if (platform === 'darwin')
        vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
      host(processes, processes, (read) => {
        if (read === 1) admit(db, lateLife, lateOwner);
      });

      const result = await sweeper.sweep();

      expect(kill.mock.calls).toEqual(
        processes
          .filter((record) => record !== lateOwner)
          .map(({ pid }) => [pid, 'SIGKILL']),
      );
      expect(result.outcomes).toContainEqual(
        expect.objectContaining({
          pid: lateOwner.pid,
          status: 'abstained',
          reason: expect.stringContaining(
            'currently registered daemon owner',
          ) as unknown,
        }),
      );
      expect(lives(db)).toEqual(expect.arrayContaining([staleLife, lateLife]));
    },
  );

  it('keeps a hint another sweep committed before retirement', async () => {
    const sweeper = openJournal();
    const other = openJournal();
    const db = openStore(store);
    admit(db, staleLife, deadOwner);
    host([], [], async (read) => {
      if (read !== 2) return;
      // The other sweep sees a marked worker, records its group, then dies.
      host([worker]);
      vi.mocked(readProcessTable)
        .mockResolvedValueOnce({ supported: true, processes: [worker] })
        .mockRejectedValueOnce(new Error('interrupted'));
      await expect(other.sweep()).rejects.toThrow('interrupted');
      host([]);
    });

    const result = await sweeper.sweep();

    expect(hints(db)).toEqual([{ life: staleLife, pid: worker.pgid }]);
    expect(lives(db)).toEqual([staleLife]);
    expect(result.outcomes).toContainEqual(
      expect.objectContaining({
        life: staleLife,
        status: 'abstained',
        reason: expect.stringContaining('during the sweep') as unknown,
      }),
    );
    // Nothing is orphaned: the next sweep enumerates the hint and settles it.
    host([]);
    await openJournal().sweep();
    expect(lives(db)).toEqual([]);
    expect(hints(db)).toEqual([]);
  });

  it('records no hint for a life another sweep already retired', async () => {
    const sweeper = openJournal();
    const other = openJournal();
    const db = openStore(store);
    admit(db, staleLife, deadOwner);
    host([worker], [worker], async (read) => {
      if (read !== 1) return;
      host([]);
      await other.sweep();
      expect(lives(db)).toEqual([]);
      vi.mocked(readProcessTable).mockRejectedValue(new Error('interrupted'));
    });

    await expect(sweeper.sweep()).rejects.toThrow('interrupted');

    expect(hints(db)).toEqual([]);
  });

  it('withholds signals while another daemon holds the journal write lock', async () => {
    const sweeper = openJournal();
    const db = openStore(store);
    admit(db, staleLife, deadOwner);
    // The marks read before the signal is the second; discovery is the first.
    host([worker], [worker], (read) => {
      if (read === 2) db.exec('BEGIN IMMEDIATE');
    });
    // Receipt writes wait out the lock in production; here one thread holds both.
    const prepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
      this: Database.Database,
      sql: string,
    ) {
      if (this !== db && db.inTransaction && sql.startsWith('UPDATE'))
        db.exec('COMMIT');
      return prepare.call(this, sql);
    });

    const result = await sweeper.sweep();

    expect(kill).not.toHaveBeenCalled();
    expect(result.outcomes).toContainEqual(
      expect.objectContaining({
        pid: worker.pid,
        status: 'abstained',
        reason: expect.stringContaining('could not be ruled out') as unknown,
      }),
    );
    expect(lives(db)).toEqual([staleLife]);
  });

  it.each([[[worker]], [[worker, identity(300)]]])(
    'admits no life between the last check and the signal, then releases the journal (%#)',
    async (processes) => {
      const sweeper = openJournal();
      const db = openStore(store);
      admit(db, staleLife, deadOwner);
      host(processes);
      const attempts: string[] = [];
      kill.mockImplementation(() => {
        try {
          admit(db, lateLife, lateOwner);
          attempts.push('admitted');
        } catch (error) {
          attempts.push((error as Error).message);
        }
        return true;
      });
      vi.mocked(readCommandTerminal).mockImplementation(async ({ pid }) => {
        if (pid === worker.pid && !lives(db).includes(lateLife))
          admit(db, lateLife, lateOwner);
        return 'terminated';
      });

      await sweeper.sweep();

      expect(attempts).toEqual(processes.map(() => 'database is locked'));
      expect(lives(db)).toContain(lateLife);
    },
  );

  it('removes hints an earlier release orphaned when it next retires a life', async () => {
    const sweeper = openJournal();
    const db = openStore(store);
    admit(db, staleLife, deadOwner);
    admit(db, lateLife, lateOwner);
    const hint = db.prepare('INSERT INTO command_pids VALUES(?,?)');
    hint.run('orphan', worker.pid);
    hint.run(lateLife, worker.pid);
    vi.mocked(readCommandTerminal).mockResolvedValue('running');
    host([lateOwner], []);

    await sweeper.sweep();

    expect(lives(db)).toEqual([lateLife]);
    expect(hints(db)).toEqual([{ life: lateLife, pid: worker.pid }]);
  });
});

it('does not accept a late owner as the anchor for an unmarked group member', async () => {
  const sweeper = openJournal();
  const db = openStore('workspace');
  admit(db, staleLife, deadOwner);
  const companion = identity(101, 100);
  host([lateOwner, companion], [lateOwner], (read) => {
    if (read === 1) admit(db, lateLife, lateOwner);
  });

  await sweeper.sweep();

  expect(kill).not.toHaveBeenCalled();
});

it('withholds signals when a late life has no known owner', async () => {
  const sweeper = openJournal();
  const db = openStore('workspace');
  admit(db, staleLife, deadOwner);
  host([worker], [worker], (read) => {
    if (read === 1) admit(db, lateLife, null);
  });

  await sweeper.sweep();

  expect(kill).not.toHaveBeenCalled();
});

it('withholds signals when a legacy journal appears after the snapshot', async () => {
  const sweeper = openJournal();
  const db = openStore('workspace');
  admit(db, staleLife, deadOwner);
  host([lateOwner], [lateOwner], (read) => {
    if (read === 1) admit(openStore('legacy'), lateLife, lateOwner);
  });

  await sweeper.sweep();

  expect(kill).not.toHaveBeenCalled();
});

it('always records a live daemon command, even if its idle life was retired', async () => {
  // An unavailable boot identity keeps another daemon from recognizing this life.
  vi.mocked(readBootIdentity).mockResolvedValueOnce(undefined);
  const live = openJournal();
  const { AGENTMONITORS_COMMAND_LIFE: life } = await live.environment();
  const db = openStore('workspace');
  live.spawned(worker.pid);
  expect(hints(db)).toEqual([{ life, pid: worker.pid }]);

  await openJournal().sweep();
  expect(lives(db)).toEqual([]);
  live.spawned(worker.pid);

  expect(lives(db)).toEqual([life]);
  expect(hints(db)).toEqual([{ life, pid: worker.pid }]);
});
