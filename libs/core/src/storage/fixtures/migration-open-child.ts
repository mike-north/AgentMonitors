/** Independent opener for the migration serialization tests (004 §2.15). */
import assert from 'node:assert/strict';
import { existsSync, writeSync } from 'node:fs';
import type { Database } from 'better-sqlite3';
import { createDb } from '../db.js';
import { recordedMigrationVersions } from './unversioned-database.js';

const waitCell = new Int32Array(new SharedArrayBuffer(4));
for (const [index, filename] of process.argv.slice(2).entries()) {
  writeSync(1, `ready ${String(index)}\n`);
  const deadline = performance.now() + 10_000;
  while (!existsSync(`${filename}.open`)) {
    if (performance.now() >= deadline)
      throw new Error('Migration open timed out');
    Atomics.wait(waitCell, 0, 0, 1);
  }

  // Inspect the connection that just opened, while peers may still be opening.
  const client = (createDb(filename) as unknown as { $client: Database })
    .$client;
  try {
    assert.deepEqual(
      recordedMigrationVersions(client),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    );
    assert.deepEqual(
      client
        .prepare(
          `
      SELECT name FROM sqlite_schema WHERE name GLOB 'external_*' OR name GLOB 'idx_external_*'
      ORDER BY name
    `,
        )
        .pluck()
        .all(),
      [
        'external_event_receipts',
        'external_object_sequences',
        'idx_external_event_receipt_key',
        'idx_external_object_sequence_key',
      ],
    );
  } finally {
    client.close();
  }
}
