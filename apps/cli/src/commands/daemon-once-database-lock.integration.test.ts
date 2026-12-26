/**
 * `daemon once` holds the workspace database open while its sources observe. A
 * file-fingerprint glob can match that database, and reading a file closes a
 * descriptor on it, which on POSIX releases every lock the process holds there
 * (002 §3.1). A peer that then closes its own connection believes it is the
 * last one and removes the WAL still in use.
 */
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
const sqliteModule = createRequire(import.meta.url).resolve('better-sqlite3');
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'am-once-lock-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeMonitor(id: string, watch: readonly string[]): void {
  const directory = path.join(root, '.claude', 'monitors', id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'MONITOR.md'),
    ['---', 'watch:', ...watch, 'urgency: normal', '---', id, ''].join('\n'),
  );
}

it.skipIf(process.platform === 'win32')(
  'keeps its database locks while observing files that include the database',
  () => {
    const db = path.join(root, 'state', 'workspace.db');
    const result = path.join(root, 'result.json');
    const peer = path.join(root, 'peer.cjs');
    // Runs inside the tick. The two monitors run together (002 §2.1), so it waits
    // on one connection until the first has read the database, then closes it.
    writeFileSync(
      peer,
      `
      const fs = require('node:fs');
      const Database = require(${JSON.stringify(sqliteModule)});
      const [, , db, result] = process.argv;
      const client = new Database(db);
      const count = client
        .prepare("SELECT count(*) FROM observation_history WHERE monitor_id = 'a-files'")
        .pluck();
      const pause = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + 10_000;
      let observed = count.get();
      while (observed === 0 && Date.now() < deadline) {
        Atomics.wait(pause, 0, 0, 50);
        observed = count.get();
      }
      client.close();
      fs.writeFileSync(result, JSON.stringify({ observed, wal: fs.existsSync(db + '-wal') }));
    `,
    );
    writeMonitor('a-files', [
      '  type: file-fingerprint',
      '  globs: ["state/*"]',
    ]);
    writeMonitor('b-peer', [
      '  type: command-poll',
      `  command: ${JSON.stringify([process.execPath, peer, db, result])}`,
    ]);

    const once = spawnSync(
      process.execPath,
      [cli, 'daemon', 'once', '--workspace', root],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          ...process.env,
          HOME: root,
          XDG_DATA_HOME: path.join(root, 'data'),
          CLAUDE_PROJECT_DIR: root,
          AGENTMONITORS_DB: db,
        },
      },
    );

    expect(once.status, once.stderr).toBe(0);
    expect(JSON.parse(readFileSync(result, 'utf8'))).toEqual({
      observed: 1,
      wal: true,
    });
  },
  30_000,
);
