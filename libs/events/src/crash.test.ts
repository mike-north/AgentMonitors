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
function run(file: string, killAt: number, side: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const running = spawn(
      process.execPath,
      [child, file, String(killAt), side],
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

/** Kill at one write, finish the work in a new process, and check the result. */
async function probe(dir: string, killAt: number, side: string) {
  const file = path.join(dir, `${String(killAt)}.sqlite`);
  const killed = await run(file, killAt, side);
  if (killed) expect(await run(file, 0, side)).toBe(false);
  const db = new Database(file, { readonly: true });
  const at = `write ${String(killAt)}`;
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
  return killed;
}

describe('a process killed at any write', () => {
  it.each(['before', 'after'])(
    'loses and repeats nothing when killed just %s it',
    async (side) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'events-crash-'));
      try {
        let next = 1;
        let kills = 0;
        let finished = false;
        const worker = async () => {
          while (!finished) {
            if (await probe(dir, next++, side)) kills += 1;
            else finished = true;
          }
        };
        await Promise.all([worker(), worker(), worker(), worker()]);
        // The loop only proves something if it killed the process many times.
        expect(kills).toBeGreaterThan(50);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
