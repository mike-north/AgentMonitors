/** Legacy journal coexistence and retirement through their owning stores (008 §4.2). */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openWorkspaceDatabase } from '../storage/db.js';
import {
  recordedMigrationVersions,
  restoreVersionTwoDatabase,
} from '../storage/fixtures/unversioned-database.js';
import { CommandProcessJournal } from './command-process-journal.js';
import {
  readBootIdentity,
  readCommandMarks,
  readCommandTerminal,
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
  readDarwinCommandTerminals: vi.fn(async () => new Map()),
}));

const sqliteModule = createRequire(import.meta.url).resolve('better-sqlite3');
const legacyLife = 'f041e328-b14f-4a2f-8766-9e73a34aafc7';
const boot = 'current-boot';
let workspace: string;
let filename: string;
const connections: Database.Database[] = [];
const journals: CommandProcessJournal[] = [];

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), 'am-journal-stores-'));
  filename = path.join(workspace, 'state.db');
  vi.mocked(readProcessTable).mockResolvedValue({
    supported: true,
    processes: [],
  });
  vi.mocked(readBootIdentity).mockResolvedValue(boot);
  vi.mocked(readCommandMarks).mockResolvedValue({
    supported: true,
    marks: new Map(),
  });
  vi.mocked(readCommandTerminal).mockResolvedValue('running');
});

afterEach(() => {
  for (const journal of journals.splice(0)) journal.close();
  for (const db of connections.splice(0)) if (db.open) db.close();
  rmSync(workspace, { recursive: true, force: true });
  vi.clearAllMocks();
});

function openJournal(dbPath = filename): CommandProcessJournal {
  const journal = CommandProcessJournal.open(dbPath, workspace);
  journals.push(journal);
  return journal;
}

function legacyDatabase(dbPath = filename): Database.Database {
  const source = new Database(`${dbPath}.commands.sqlite`);
  connections.push(source);
  // Released journals before vnode support used the same ownership and PID tables.
  source.exec(`
    CREATE TABLE command_lives (life TEXT PRIMARY KEY, workspace TEXT NOT NULL, boot TEXT NOT NULL, owner TEXT NOT NULL);
    CREATE TABLE command_pids (life TEXT NOT NULL, pid INTEGER NOT NULL, PRIMARY KEY (life, pid));
    CREATE TABLE restart_sweeps (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, result TEXT NOT NULL);
  `);
  return source;
}

function legacyReader(dbPath = filename): Database.Database {
  const reader = new Database(`${dbPath}.commands.sqlite`, {
    fileMustExist: true,
  });
  connections.push(reader);
  return reader;
}

function workspaceReader(): Database.Database {
  const reader = new Database(filename, { fileMustExist: true });
  connections.push(reader);
  return reader;
}

function lives(db: Database.Database): unknown[] {
  return db
    .prepare('SELECT life FROM command_lives ORDER BY life')
    .pluck()
    .all();
}

it('keeps an older process writable while upgrading and sees its later admission on sweep', async () => {
  const baseline = openWorkspaceDatabase(filename);
  restoreVersionTwoDatabase(baseline);
  baseline.close();
  legacyDatabase().close();
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    const Database = require(process.argv[1]);
    const db = new Database(process.argv[2], { fileMustExist: true });
    db.pragma('synchronous = FULL');
    process.on('message', (message) => {
      if (message === 'admit') {
        db.prepare('INSERT INTO command_lives VALUES (?, ?, ?, ?)').run(
          process.argv[3], process.argv[4], process.argv[5],
          JSON.stringify({ pid: process.pid, pgid: process.pid, startTime: 'legacy-owner' }),
        );
        process.send('admitted');
      } else if (message === 'spawned') {
        db.prepare('INSERT INTO command_pids VALUES (?, ?)').run(process.argv[3], 12000);
        process.send('recorded');
      } else {
        db.close();
        process.disconnect();
      }
    });
    process.send('open');
  `,
      sqliteModule,
      `${filename}.commands.sqlite`,
      legacyLife,
      workspace,
      boot,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  const exited = once(child, 'exit');
  try {
    expect((await once(child, 'message'))[0]).toBe('open');
    const journal = openJournal();
    const current = workspaceReader();
    expect(recordedMigrationVersions(current)).toEqual([1, 2, 3]);
    expect(lives(current)).toEqual([]);

    const admitted = once(child, 'message');
    child.send('admit');
    expect((await admitted)[0]).toBe('admitted');
    if (child.pid === undefined) throw new Error('Missing legacy owner PID');
    vi.mocked(readProcessTable).mockResolvedValue({
      supported: true,
      processes: [
        { pid: child.pid, pgid: child.pid, startTime: 'legacy-owner' },
      ],
    });
    expect(await journal.sweep()).toMatchObject({
      status: 'complete',
      outcomes: [{ life: legacyLife, pid: child.pid, status: 'owner-alive' }],
    });

    const recorded = once(child, 'message');
    child.send('spawned');
    expect((await recorded)[0]).toBe('recorded');
    child.send('close');
    expect(await exited).toEqual([0, null]);

    const legacy = legacyReader();
    expect(lives(legacy)).toEqual([legacyLife]);
    expect(
      legacy
        .prepare('SELECT pid FROM command_pids WHERE life = ?')
        .pluck()
        .all(legacyLife),
    ).toEqual([12000]);
    expect(lives(current)).toEqual([]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}, 15_000);

it.skipIf(process.platform === 'win32')(
  'recovers a hot rollback journal during sweep and keeps its committed hints in the sidecar',
  async () => {
    const source = legacyDatabase();
    source
      .prepare('INSERT INTO command_lives VALUES (?, ?, ?, ?)')
      .run(legacyLife, workspace, boot, 'null');
    const insert = source.prepare('INSERT INTO command_pids VALUES (?, ?)');
    source.transaction(() => {
      for (let pid = 1000; pid <= 13_000; pid++) insert.run(legacyLife, pid);
    })();
    source.close();

    const sidecar = `${filename}.commands.sqlite`;
    const crash = spawnSync(
      process.execPath,
      [
        '-e',
        `
    const Database = require(process.argv[1]);
    const db = new Database(process.argv[2], { fileMustExist: true });
    db.pragma('cache_size = 10');
    db.pragma('synchronous = FULL');
    db.exec('BEGIN IMMEDIATE; UPDATE command_pids SET pid = pid + 20000');
    process.kill(process.pid, 'SIGKILL');
  `,
        sqliteModule,
        sidecar,
      ],
      { encoding: 'utf8', timeout: 5000 },
    );
    expect(crash.error).toBeUndefined();
    expect(crash.signal, crash.stderr).toBe('SIGKILL');
    const rollback = `${sidecar}-journal`;
    const journal = openJournal();
    expect(readFileSync(rollback).subarray(0, 8).toString('hex')).toBe(
      'd9d505f920a163d7',
    );

    expect(await journal.sweep()).toMatchObject({
      status: 'complete',
      outcomes: [
        {
          life: legacyLife,
          status: 'abstained',
          reason: expect.stringContaining('identity was unavailable'),
        },
      ],
    });
    expect(existsSync(rollback)).toBe(false);
    expect(
      legacyReader()
        .prepare('SELECT pid FROM command_pids ORDER BY pid')
        .pluck()
        .all(),
    ).toEqual(Array.from({ length: 12_001 }, (_, index) => 1000 + index));
    expect(
      workspaceReader().prepare('SELECT pid FROM command_pids').all(),
    ).toEqual([]);
  },
  10_000,
);

it('reconciles both stores and retires lives only from their owning database', async () => {
  const admission = openJournal();
  const workspaceLife = (await admission.environment())
    .AGENTMONITORS_COMMAND_LIFE;
  expect(workspaceLife).toBeDefined();
  admission.spawned(12001);
  expect(existsSync(`${filename}.commands.sqlite`)).toBe(false);
  const upgraded = openJournal();
  const current = workspaceReader();
  expect(lives(current)).toEqual([workspaceLife]);

  // A legacy journal can appear even after the current journal has opened.
  const legacy = legacyDatabase();
  legacy
    .prepare('INSERT INTO command_lives VALUES (?, ?, ?, ?)')
    .run(legacyLife, workspace, boot, 'null');
  legacy
    .prepare('INSERT INTO command_pids VALUES (?, ?)')
    .run(legacyLife, 12000);
  legacy
    .prepare('INSERT INTO restart_sweeps VALUES (?, ?, ?)')
    .run(99, workspace, '{"status":"complete","outcomes":[]}');
  vi.mocked(readBootIdentity).mockResolvedValue('subsequent-boot');
  expect(await upgraded.sweep()).toMatchObject({
    status: 'complete',
    outcomes: expect.arrayContaining([
      { life: legacyLife, pid: 12000, status: 'gone' },
      { life: workspaceLife, pid: 12001, status: 'gone' },
    ]),
  });

  expect(lives(legacy)).toEqual([]);
  expect(lives(current)).toEqual([]);
  expect(legacy.prepare('SELECT * FROM command_pids').all()).toEqual([]);
  expect(current.prepare('SELECT * FROM command_pids').all()).toEqual([]);
  expect(legacy.prepare('SELECT id FROM restart_sweeps').pluck().all()).toEqual(
    [99],
  );
  expect(
    current.prepare('SELECT id FROM restart_sweeps').pluck().all(),
  ).toEqual([1]);
  const restarted = openJournal();
  expect(await restarted.sweep()).toMatchObject({
    status: 'complete',
    outcomes: [],
  });
  expect(existsSync(`${filename}.commands.sqlite`)).toBe(true);
});

it.skipIf(process.platform === 'win32')(
  'uses only the configured sidecar spelling at sweep and ignores unrelated files at open',
  async () => {
    openWorkspaceDatabase(filename).close();
    const alias = path.join(workspace, 'alias.db');
    symlinkSync(filename, alias);
    const loop = path.join(workspace, 'unrelated.db');
    symlinkSync(loop, loop);
    writeFileSync(`${loop}.commands.sqlite`, 'unrelated');
    const legacy = legacyDatabase(alias);
    legacy
      .prepare('INSERT INTO command_lives VALUES (?, ?, ?, ?)')
      .run(legacyLife, workspace, boot, 'null');
    expect(await openJournal().sweep()).toMatchObject({
      status: 'complete',
      outcomes: [],
    });
    expect(await openJournal(alias).sweep()).toMatchObject({
      status: 'complete',
      outcomes: [{ life: legacyLife, status: 'abstained' }],
    });
    expect(lives(legacy)).toEqual([legacyLife]);
    expect(lives(workspaceReader())).toEqual([]);
  },
);

it.skipIf(process.platform === 'win32')(
  'looks up the legacy sidecar through a symlink before traversing its parent',
  async () => {
    const parent = path.join(workspace, 'physical-parent');
    const child = path.join(parent, 'child');
    const alias = path.join(workspace, 'alias');
    mkdirSync(child, { recursive: true });
    symlinkSync(child, alias);
    const configured = `${alias}/../state.db`;
    const legacy = legacyDatabase(configured);
    legacy
      .prepare('INSERT INTO command_lives VALUES (?, ?, ?, ?)')
      .run(legacyLife, workspace, boot, 'null');
    expect(existsSync(`${parent}/state.db.commands.sqlite`)).toBe(true);
    expect(existsSync(`${filename}.commands.sqlite`)).toBe(false);
    expect(await openJournal(configured).sweep()).toMatchObject({
      status: 'complete',
      outcomes: [{ life: legacyLife, status: 'abstained' }],
    });
    expect(lives(legacy)).toEqual([legacyLife]);
  },
);

it('reports a failed legacy read as incomplete and leaves the workspace usable', async () => {
  writeFileSync(`${filename}.commands.sqlite`, 'invalid sidecar');
  const journal = openJournal();
  const mark = await journal.environment();
  expect(await journal.sweep()).toMatchObject({
    status: 'incomplete',
    outcomes: [
      {
        status: 'abstained',
        reason: expect.stringContaining('Legacy command journal'),
      },
    ],
  });
  const current = workspaceReader();
  expect(recordedMigrationVersions(current)).toEqual([1, 2, 3]);
  expect(lives(current)).toEqual([mark.AGENTMONITORS_COMMAND_LIFE]);
  expect(readFileSync(`${filename}.commands.sqlite`, 'utf8')).toBe(
    'invalid sidecar',
  );
});

it('rejects unrelated views before reconciliation and completes the workspace receipt', async () => {
  const unrelated = new Database(`${filename}.commands.sqlite`);
  connections.push(unrelated);
  unrelated.exec(`
    CREATE TABLE inventory (life TEXT, workspace TEXT, boot TEXT, owner TEXT);
    CREATE VIEW command_lives AS SELECT * FROM inventory;
    CREATE VIEW command_pids AS SELECT life, 12002 AS pid FROM inventory;
  `);
  unrelated
    .prepare('INSERT INTO inventory VALUES (?, ?, ?, ?)')
    .run(legacyLife, workspace, 'earlier-boot', 'null');

  const journal = openJournal();
  const receipt = await journal.sweep();
  expect(receipt).toMatchObject({
    status: 'incomplete',
    outcomes: [
      {
        status: 'abstained',
        reason: expect.stringContaining(
          'expected command_lives and command_pids tables',
        ),
      },
    ],
  });
  const current = workspaceReader();
  expect(
    current.prepare('SELECT result FROM restart_sweeps').pluck().all(),
  ).toEqual([JSON.stringify(receipt)]);
  expect(await journal.environment()).toHaveProperty(
    'AGENTMONITORS_COMMAND_LIFE',
  );
  expect(lives(unrelated)).toEqual([legacyLife]);
  expect(
    unrelated.prepare('SELECT pid FROM command_pids').pluck().all(),
  ).toEqual([12002]);
});

function recordLife(db: Database.Database, owner: ProcessIdentityRecord): void {
  db.prepare(
    'INSERT INTO command_lives (life, workspace, boot, owner) VALUES (?, ?, ?, ?)',
  ).run(legacyLife, workspace, boot, JSON.stringify(owner));
}

it('records one abstention and preserves both copies of a repeated life and PID hint', async () => {
  const journal = openJournal();
  const current = workspaceReader();
  const legacy = legacyDatabase();
  for (const store of [current, legacy]) {
    recordLife(store, { pid: 12003, pgid: 12003, startTime: 'dead owner' });
    store
      .prepare('INSERT INTO command_pids VALUES (?, ?)')
      .run(legacyLife, 12002);
  }
  expect(await journal.sweep()).toMatchObject({
    status: 'incomplete',
    outcomes: [
      {
        life: legacyLife,
        status: 'abstained',
        reason: expect.stringContaining('both journals'),
      },
    ],
  });
  for (const store of [current, legacy]) {
    expect(lives(store)).toEqual([legacyLife]);
    expect(store.prepare('SELECT pid FROM command_pids').pluck().all()).toEqual(
      [12002],
    );
  }
});

it.skipIf(process.platform === 'win32')(
  'reconciles a sidecar symlink to the workspace database only once',
  async () => {
    const journal = openJournal();
    const owner = { pid: 12001, pgid: 12001, startTime: 'running owner' };
    recordLife(workspaceReader(), owner);
    symlinkSync(filename, `${filename}.commands.sqlite`);
    vi.mocked(readProcessTable).mockResolvedValue({
      supported: true,
      processes: [owner],
    });

    expect(await journal.sweep()).toMatchObject({
      status: 'complete',
      outcomes: [{ life: legacyLife, pid: owner.pid, status: 'owner-alive' }],
    });
  },
);

it('withholds signals when a repeated life has a live owner in the legacy journal', async () => {
  const journal = openJournal();
  const current = workspaceReader();
  const legacy = legacyDatabase();
  const liveOwner = { pid: 12001, pgid: 12001, startTime: 'running owner' };
  const worker = { pid: 12002, pgid: 12002, startTime: 'running worker' };
  recordLife(current, { pid: 12003, pgid: 12003, startTime: 'dead owner' });
  recordLife(legacy, liveOwner);
  vi.mocked(readProcessTable).mockResolvedValue({
    supported: true,
    processes: [liveOwner, worker],
  });
  vi.mocked(readCommandMarks).mockResolvedValue({
    supported: true,
    marks: new Map([[worker.pid, legacyLife]]),
  });
  vi.mocked(readCommandTerminal).mockImplementation(async ({ pid }) =>
    pid === liveOwner.pid ? 'running' : 'terminated',
  );

  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  try {
    const receipt = await journal.sweep();
    expect(kill).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({
      status: 'incomplete',
      outcomes: [
        {
          life: legacyLife,
          status: 'abstained',
          reason: expect.stringContaining('both journals'),
        },
      ],
    });
    expect(lives(current)).toEqual([legacyLife]);
    expect(lives(legacy)).toEqual([legacyLife]);
  } finally {
    kill.mockRestore();
  }
});

it('keeps command writes FULL-synchronous on their own workspace connection', () => {
  const runtime = openWorkspaceDatabase(filename);
  connections.push(runtime);
  runtime.pragma('synchronous = NORMAL');
  const journal = openJournal();
  const store = (journal as unknown as { sql: Database.Database }).sql;
  expect(store).not.toBe(runtime);
  expect(store.pragma('synchronous', { simple: true })).toBe(2);
  expect(store.pragma('journal_mode', { simple: true })).toBe('wal');
  expect(runtime.pragma('synchronous', { simple: true })).toBe(1);
});
