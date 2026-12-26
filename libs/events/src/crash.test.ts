import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const child = fileURLToPath(
  new URL('./__fixtures__/crash-child.fixture.mjs', import.meta.url),
);

/** @returns whether the process was killed, rather than finishing. */
function run(killAt: number, side: string, files: string[]): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const running = spawn(
      process.execPath,
      [child, String(killAt), side, ...files],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    running.stderr.on('data', (chunk) => (stderr += String(chunk)));
    running.on('error', reject);
    running.on('close', (code, signal) => {
      if (signal === 'SIGKILL') resolve(true);
      else if (code === 0) resolve(false);
      else reject(new Error(stderr));
    });
  });
}

/** Check that the finished work lost and repeated nothing. */
function check(file: string) {
  const db = new Database(file, { readonly: true });
  const at = path.basename(file);
  const column = (sql: string) => db.prepare(sql).pluck().all();
  expect(column('SELECT n FROM delivered ORDER BY rowid'), at).toEqual([
    1, 2, 3,
  ]);
  // Called at least once for each event, and never under a fourth delivery id.
  expect(column('SELECT COUNT(DISTINCT delivery_id) FROM calls'), at).toEqual([
    3,
  ]);
  expect(column('SELECT COUNT(*) FROM events_queue'), at).toEqual([0]);
  db.close();
}

describe('a process killed at any write', () => {
  it.each(['before', 'after'])(
    'loses and repeats nothing when killed just %s it',
    async (side) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'events-crash-'));
      try {
        const files: string[] = [];
        let finished = false;
        // Two at a time: other packages' tests share this machine.
        const worker = async () => {
          while (!finished) {
            const killAt = files.length + 1;
            const file = path.join(dir, `write-${String(killAt)}.sqlite`);
            files.push(file);
            if (!(await run(killAt, side, [file]))) finished = true;
          }
        };
        await Promise.all([worker(), worker()]);
        // One new process finishes the work every killed one left behind.
        expect(await run(0, side, files)).toBe(false);
        for (const file of files) check(file);
        // The loop only proves something if it killed the process many times.
        expect(files.length).toBeGreaterThan(50);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
