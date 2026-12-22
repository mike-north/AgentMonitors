/** External receipt and sequence persistence contracts (002 §15, 004 §2.15). */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { expect, it } from 'vitest';
import { createDb } from '../storage/db.js';
import {
  externalEventReceipts,
  externalObjectSequences,
} from '../storage/schema.js';
import { RuntimeStore } from '../runtime/store.js';

const timestamp = new Date('2026-01-01T00:00:00.000Z');
const receipt = {
  id: '01M6BFP5G00000000000000001',
  workspaceIdentity: '/workspace-a',
  monitorId: 'build-health',
  source: 'build-system',
  upstreamEventId: 'delivery-1',
  semanticHash: 'a'.repeat(64),
  objectId: 'build-1',
  objectSequence: 7,
  eventKind: 'build.updated',
  changeKind: 'modified',
  occurredAt: '2026-01-01T01:00:00+01:00',
  outcome: 'held',
  acceptedAt: timestamp,
  updatedAt: timestamp,
} satisfies typeof externalEventReceipts.$inferInsert;

const sequence = {
  id: '01M6BFP5G00000000000000002',
  workspaceIdentity: receipt.workspaceIdentity,
  monitorId: receipt.monitorId,
  source: receipt.source,
  objectId: receipt.objectId,
  highestSequence: receipt.objectSequence,
  receiptId: receipt.id,
  upstreamEventId: receipt.upstreamEventId,
  updatedAt: timestamp,
} satisfies typeof externalObjectSequences.$inferInsert;

function openFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'agentmon-ingress-schema-'));
  const runtimeDb = createDb(path.join(root, 'state.db'));
  const client = (runtimeDb as unknown as { $client: Database }).$client;
  return {
    client,
    db: drizzle(client),
    store: new RuntimeStore(runtimeDb),
    close() {
      client.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function columnShape(client: Database, table: string) {
  return client
    .prepare(
      `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)`,
    )
    .raw()
    .all(table);
}

it('creates the receipt and sequence columns with the specified types and defaults', () => {
  const { client, db, close } = openFixture();
  try {
    expect(columnShape(client, 'external_event_receipts')).toEqual([
      ['id', 'TEXT', 1, null, 1],
      ['workspace_identity', 'TEXT', 1, null, 0],
      ['monitor_id', 'TEXT', 1, null, 0],
      ['source', 'TEXT', 1, null, 0],
      ['upstream_event_id', 'TEXT', 1, null, 0],
      ['semantic_hash', 'TEXT', 1, null, 0],
      ['object_id', 'TEXT', 1, null, 0],
      ['object_sequence', 'INTEGER', 1, null, 0],
      ['event_kind', 'TEXT', 1, null, 0],
      ['change_kind', 'TEXT', 1, null, 0],
      ['occurred_at', 'TEXT', 1, null, 0],
      ['outcome', 'TEXT', 1, null, 0],
      ['event_ids', 'TEXT', 1, "'[]'", 0],
      ['attempt_count', 'INTEGER', 1, '0', 0],
      ['last_error', 'TEXT', 0, null, 0],
      ['next_attempt_at', 'INTEGER', 0, null, 0],
      ['accepted_at', 'INTEGER', 1, null, 0],
      ['materialized_at', 'INTEGER', 0, null, 0],
      ['updated_at', 'INTEGER', 1, null, 0],
    ]);
    expect(columnShape(client, 'external_object_sequences')).toEqual([
      ['id', 'TEXT', 1, null, 1],
      ['workspace_identity', 'TEXT', 1, null, 0],
      ['monitor_id', 'TEXT', 1, null, 0],
      ['source', 'TEXT', 1, null, 0],
      ['object_id', 'TEXT', 1, null, 0],
      ['highest_sequence', 'INTEGER', 1, null, 0],
      ['receipt_id', 'TEXT', 1, null, 0],
      ['upstream_event_id', 'TEXT', 1, null, 0],
      ['updated_at', 'INTEGER', 1, null, 0],
    ]);

    // Raw SQLite omits the defaulted columns so it tests the DDL defaults.
    client
      .prepare(
        `
      INSERT INTO external_event_receipts (
        id, workspace_identity, monitor_id, source, upstream_event_id, semantic_hash,
        object_id, object_sequence, event_kind, change_kind, occurred_at, outcome,
        next_attempt_at, accepted_at, materialized_at, updated_at
      ) VALUES (
        @id, @workspaceIdentity, @monitorId, @source, @upstreamEventId, @semanticHash,
        @objectId, @objectSequence, @eventKind, @changeKind, @occurredAt, @outcome,
        1767225603, 1767225600, 1767225601, 1767225602
      )
    `,
      )
      .run(receipt);
    expect(db.select().from(externalEventReceipts).get()).toEqual({
      ...receipt,
      eventIds: '[]',
      attemptCount: 0,
      lastError: null,
      nextAttemptAt: new Date('2026-01-01T00:00:03.000Z'),
      materializedAt: new Date('2026-01-01T00:00:01.000Z'),
      updatedAt: new Date('2026-01-01T00:00:02.000Z'),
    });
    db.insert(externalObjectSequences).values(sequence).run();
    expect(
      client
        .prepare('SELECT updated_at FROM external_object_sequences')
        .pluck()
        .get(),
    ).toBe(1767225600);
    expect(db.select().from(externalObjectSequences).get()).toEqual(sequence);
  } finally {
    close();
  }
});

it('enforces exact workspace, monitor, source and event or object keys', () => {
  const { client, db, close } = openFixture();
  try {
    const insertReceipt = (values: typeof externalEventReceipts.$inferInsert) =>
      db.insert(externalEventReceipts).values(values).run();
    const insertSequence = (
      values: typeof externalObjectSequences.$inferInsert,
    ) => db.insert(externalObjectSequences).values(values).run();
    insertReceipt(receipt);
    insertSequence(sequence);
    expect(() =>
      insertReceipt({ ...receipt, id: 'duplicate-key', objectId: 'build-2' }),
    ).toThrow(
      /UNIQUE constraint failed: external_event_receipts\.workspace_identity/,
    );
    expect(() =>
      insertSequence({
        ...sequence,
        id: 'duplicate-key',
        upstreamEventId: 'delivery-2',
      }),
    ).toThrow(
      /UNIQUE constraint failed: external_object_sequences\.workspace_identity/,
    );
    const otherScopes = [
      { workspaceIdentity: '/workspace-b' },
      { monitorId: 'other-monitor' },
      { source: 'other-source' },
    ];
    for (const [index, fields] of [
      ...otherScopes,
      { upstreamEventId: 'delivery-2' },
    ].entries()) {
      insertReceipt({ ...receipt, ...fields, id: `receipt-${String(index)}` });
    }
    for (const [index, fields] of [
      ...otherScopes,
      { objectId: 'build-2' },
    ].entries()) {
      insertSequence({
        ...sequence,
        ...fields,
        id: `sequence-${String(index)}`,
      });
    }
    for (const [definition, index, key, id] of [
      [
        externalEventReceipts,
        'idx_external_event_receipt_key',
        'upstream_event_id',
        receipt.id,
      ],
      [
        externalObjectSequences,
        'idx_external_object_sequence_key',
        'object_id',
        sequence.id,
      ],
    ] as const) {
      const { name: table, indexes } = getTableConfig(definition);
      const keyColumns = ['workspace_identity', 'monitor_id', 'source', key];
      expect(
        indexes.map(({ config }) => ({
          name: config.name,
          unique: config.unique,
          columns: config.columns.map((column) =>
            'name' in column ? column.name : undefined,
          ),
        })),
      ).toEqual([{ name: index, unique: true, columns: keyColumns }]);
      expect(
        client
          .prepare(
            `SELECT name, "unique", partial FROM pragma_index_list(?) WHERE origin = 'c'`,
          )
          .raw()
          .all(table),
      ).toEqual([[index, 1, 0]]);
      expect(
        client
          .prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
          .pluck()
          .all(index),
      ).toEqual(keyColumns);
      expect(() =>
        client.prepare(`UPDATE ${table} SET id = NULL WHERE id = ?`).run(id),
      ).toThrow(`NOT NULL constraint failed: ${table}.id`);
    }
  } finally {
    close();
  }
});

it('keeps receipt and sequence rows independent of source and notify checkpoints', () => {
  const { client, db, store, close } = openFixture();
  try {
    expect(
      client
        .prepare(`SELECT name FROM pragma_table_xinfo('monitor_state')`)
        .pluck()
        .all(),
    ).toEqual([
      'id',
      'monitor_id',
      'workspace_path',
      'last_observation_at',
      'last_fingerprint',
      'source_state',
      'notify_state',
      'updated_at',
    ]);
    for (const table of [
      'monitor_state',
      'external_event_receipts',
      'external_object_sequences',
    ]) {
      expect(
        client.prepare('SELECT * FROM pragma_foreign_key_list(?)').all(table),
      ).toEqual([]);
    }
    expect(
      client
        .prepare(
          `SELECT name FROM sqlite_schema WHERE type = 'trigger'
      AND tbl_name IN ('monitor_state', 'external_event_receipts', 'external_object_sequences')
      AND name NOT GLOB 'fence_*'`,
        )
        .all(),
    ).toEqual([]);

    const { monitorId, workspaceIdentity } = receipt;
    const checkpoint = {
      sourceState: { cursor: 3 },
      notifyState: {},
      lastObservationAt: timestamp,
    };
    store.setMonitorState(monitorId, workspaceIdentity, checkpoint);
    expect(db.select().from(externalEventReceipts).all()).toEqual([]);
    expect(db.select().from(externalObjectSequences).all()).toEqual([]);

    db.insert(externalEventReceipts).values(receipt).run();
    db.insert(externalObjectSequences).values(sequence).run();
    expect(store.getMonitorState(monitorId, workspaceIdentity)).toEqual(
      checkpoint,
    );
    const receiptBefore = db.select().from(externalEventReceipts).get();
    expect(receiptBefore?.eventIds).toBe('[]');
    store.setMonitorState(monitorId, workspaceIdentity, {
      ...checkpoint,
      sourceState: { cursor: 4 },
    });
    expect(db.select().from(externalEventReceipts).all()).toEqual([
      receiptBefore,
    ]);
    expect(db.select().from(externalObjectSequences).all()).toEqual([sequence]);
  } finally {
    close();
  }
});
