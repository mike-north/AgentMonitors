/** Exact-scope receipt and sequence reads (002 §2.6.2, 004 §2.15). */
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../storage/db.js';
import { RuntimeStore } from '../runtime/store.js';
import type { ExternalEventReceiptInput } from '../runtime/types.js';
import {
  RECEIPT_EVENT_ID,
  RECEIPT_MATERIALIZED_AT,
  RECEIPT_NOW,
  cleanupReceiptTempDirs,
  receiptInput,
  receiptScratchDb,
} from './persistence.fixtures.js';

const clients = new Set<Database>();
afterEach(() => {
  vi.restoreAllMocks();
  for (const client of clients) client.close();
  clients.clear();
  cleanupReceiptTempDirs();
});

function openStore(dbPath = ':memory:') {
  const db = createDb(dbPath);
  const client = (db as unknown as { $client: Database }).$client;
  clients.add(client);
  return { store: new RuntimeStore(db), client };
}

function accept(
  store: RuntimeStore,
  input: ExternalEventReceiptInput = receiptInput(),
): string {
  const decision = store.withExternalEventReceipt(
    input,
    () => ({
      outcome: 'materialized',
      eventIds: [RECEIPT_EVENT_ID],
      materializedAt: RECEIPT_MATERIALIZED_AT,
    }),
    RECEIPT_NOW,
  );
  if (decision.decision !== 'accepted') throw new Error('expected acceptance');
  return decision.receipt.receiptId;
}

const route = {
  workspaceIdentity: '/workspace-a',
  monitorId: 'build-health',
  source: 'example-build-system',
  objectId: 'build-group-123',
};

function readSequence(store: RuntimeStore, key = route) {
  return store.externalObjectSequence(
    key.workspaceIdentity,
    key.monitorId,
    key.source,
    key.objectId,
  );
}

describe('receipt status', () => {
  it('reads compact status from a reopened connection without write access', () => {
    const dbPath = receiptScratchDb();
    const writer = openStore(dbPath);
    const receiptId = accept(writer.store);
    const { store, client } = openStore(dbPath);
    client.pragma('query_only = ON');
    expect(
      store.externalEventReceiptStatus(route.workspaceIdentity, receiptId),
    ).toEqual({
      receiptId,
      monitorId: route.monitorId,
      source: route.source,
      objectId: route.objectId,
      upstreamEventId: 'delivery-42',
      objectSequence: 42,
      eventKind: 'build.updated',
      changeKind: 'modified',
      occurredAt: '2026-08-13T17:59:59.000Z',
      outcome: 'materialized',
      eventIds: [RECEIPT_EVENT_ID],
      attemptCount: 0,
      lastError: null,
      nextAttemptAt: null,
      acceptedAt: RECEIPT_NOW,
      materializedAt: RECEIPT_MATERIALIZED_AT,
      updatedAt: RECEIPT_NOW,
    });
    expect(
      store.externalEventReceiptStatus(route.workspaceIdentity, 'missing'),
    ).toBeNull();
    expect(
      store.externalEventReceiptStatus('/workspace-b', receiptId),
    ).toBeNull();
    expect(readSequence(store)).toEqual({
      ...route,
      highestSequence: 42,
      receiptId,
      upstreamEventId: 'delivery-42',
      updatedAt: RECEIPT_NOW,
    });
  });

  it.each([
    "monitor_id = ''",
    "event_kind = 'PRIVATE-' || substr(hex(zeroblob(257)), 1, 513)",
    "outcome = 'PRIVATE-OUTCOME'",
    'event_ids = \'["same","same"]\'',
    'object_sequence = 9007199254740993',
    'attempt_count = 1.5',
    "accepted_at = ''",
    "materialized_at = x'313233'",
    'updated_at = 1.5',
    "next_attempt_at = ''",
    "semantic_hash = 'PRIVATE-HASH'",
  ])('refuses corrupt stored fields in its own scope (%s)', (change) => {
    const { client, store } = openStore();
    const receiptId = accept(store);
    client.exec(`UPDATE external_event_receipts SET ${change}`);
    expect(
      store.externalEventReceiptStatus('/workspace-b', receiptId),
    ).toBeNull();
    expect(() =>
      store.externalEventReceiptStatus(route.workspaceIdentity, receiptId),
    ).toThrow(/^Stored external event receipt is invalid: (?!.*PRIVATE)/);
  });

  it('returns a coherent failed receipt and refuses unsafe retry diagnostics', () => {
    const { client, store } = openStore();
    const receiptId = accept(store);
    client.exec(`UPDATE external_event_receipts SET outcome = 'failed', event_ids = '[]',
      materialized_at = NULL, attempt_count = 3, last_error = 'materialization failed'`);
    expect(
      store.externalEventReceiptStatus(route.workspaceIdentity, receiptId),
    ).toMatchObject({
      outcome: 'failed',
      attemptCount: 3,
      eventIds: [],
      lastError: 'materialization failed',
    });
    for (const value of [
      'PRIVATE\nDETAIL',
      'x'.repeat(1025),
      Buffer.from('PRIVATE'),
    ]) {
      client
        .prepare('UPDATE external_event_receipts SET last_error = ?')
        .run(value);
      expect(() =>
        store.externalEventReceiptStatus(route.workspaceIdentity, receiptId),
      ).toThrow('Stored external event receipt is invalid: retry state.');
    }
  });

  it('preserves literal U+FFFD and refuses malformed stored text on lookup and acceptance', () => {
    const { client, store } = openStore();
    const input = receiptInput({
      upstreamEventId: 'delivery-\ufffd',
      eventKind: '\ufeffbuild-\ufffd',
    });
    const receiptId = accept(store, input);
    expect(
      store.externalEventReceiptStatus(route.workspaceIdentity, receiptId),
    ).toMatchObject({
      upstreamEventId: input.envelope.upstreamEventId,
      eventKind: input.envelope.eventKind,
    });
    expect(readSequence(store)?.upstreamEventId).toBe(
      input.envelope.upstreamEventId,
    );

    client
      .prepare(
        'UPDATE external_event_receipts SET upstream_event_id = CAST(? AS TEXT)',
      )
      .run(Buffer.concat([Buffer.from('delivery-'), Buffer.from([0x80])]));
    expect(
      store.externalEventReceiptStatus('/workspace-b', receiptId),
    ).toBeNull();
    expect(
      readSequence(store, { ...route, workspaceIdentity: '/workspace-b' }),
    ).toBeNull();
    expect(() =>
      store.externalEventReceiptStatus(route.workspaceIdentity, receiptId),
    ).toThrow(
      'Stored external event receipt is invalid: text encoding or storage type.',
    );
    expect(() => readSequence(store)).toThrow(
      'Stored external event receipt is invalid: text encoding or storage type.',
    );
    const work = vi.fn(() => ({ outcome: 'held' as const }));
    expect(() => store.withExternalEventReceipt(input, work)).toThrow(
      'Stored external event receipt is invalid: text encoding or storage type.',
    );
    expect(work).not.toHaveBeenCalled();
  });

  it.each([
    ['event IDs', `event_ids = CAST(x'5B226576656E742D80225D' AS TEXT)`],
    [
      'retry diagnostics',
      `outcome = 'failed', event_ids = '[]', materialized_at = NULL,
      attempt_count = 1, last_error = CAST(x'6572726F722D80' AS TEXT)`,
    ],
  ])('refuses malformed UTF-8 in stored %s', (_field, update) => {
    const { client, store } = openStore();
    const receiptId = accept(store);
    client.exec(`UPDATE external_event_receipts SET ${update}`);
    expect(() =>
      store.externalEventReceiptStatus(route.workspaceIdentity, receiptId),
    ).toThrow(/^Stored external event receipt is invalid:/);
    expect(() => readSequence(store)).toThrow(
      /^Stored external event receipt is invalid:/,
    );
  });

  it('refuses receipt writes before the callback when SQLite stores text in UTF-16', () => {
    const dbPath = receiptScratchDb();
    const legacy = new Database(dbPath);
    try {
      legacy.exec(
        `PRAGMA encoding = 'UTF-16le'; CREATE TABLE legacy_probe (value TEXT)`,
      );
    } finally {
      legacy.close();
    }
    const { client, store } = openStore(dbPath);
    expect(client.pragma('encoding', { simple: true })).toBe('UTF-16le');
    const work = vi.fn(() => ({ outcome: 'held' as const }));
    expect(() => store.withExternalEventReceipt(receiptInput(), work)).toThrow(
      'External receipt storage requires UTF-8 SQLite encoding.',
    );
    expect(work).not.toHaveBeenCalled();
    expect(readSequence(store)).toBeNull();
  });
});

describe('external object sequences', () => {
  it.each([
    ['workspaceIdentity', '/workspace-b', '/workspace-missing'],
    ['monitorId', 'deploy-health', 'missing-monitor'],
    ['source', 'another-source', 'missing-source'],
    ['objectId', 'build-group-456', 'missing-object'],
  ] as const)('matches %s exactly', (field, siblingValue, absentValue) => {
    const { store } = openStore();
    const base = accept(store);
    const siblingRoute = { ...route, [field]: siblingValue };
    const { workspaceIdentity, ...dimensions } = siblingRoute;
    const sibling = accept(
      store,
      receiptInput(
        { ...dimensions, objectSequence: 9, upstreamEventId: 'delivery-9' },
        workspaceIdentity,
      ),
    );
    expect(readSequence(store)).toMatchObject({
      highestSequence: 42,
      receiptId: base,
    });
    expect(readSequence(store, siblingRoute)).toEqual({
      ...siblingRoute,
      highestSequence: 9,
      receiptId: sibling,
      upstreamEventId: 'delivery-9',
      updatedAt: RECEIPT_NOW,
    });
    expect(readSequence(store, { ...route, [field]: absentValue })).toBeNull();
  });

  it.each([
    "highest_sequence = 'PRIVATE-SEQUENCE'",
    'highest_sequence = -1',
    'highest_sequence = 1.5',
    'highest_sequence = 9007199254740993',
    "receipt_id = ''",
    "receipt_id = 'PRIVATE-MISSING'",
    "upstream_event_id = ''",
    "upstream_event_id = 'PRIVATE-EVENT'",
    "updated_at = x'313233'",
    'updated_at = 1.5',
    'highest_sequence = 41',
  ])('refuses an invalid mark (%s)', (change) => {
    const { store, client } = openStore();
    accept(store);
    client.exec(`UPDATE external_object_sequences SET ${change}`);
    expect(() => readSequence(store)).toThrow(
      'Stored external object sequence is invalid.',
    );
    expect(
      readSequence(store, { ...route, workspaceIdentity: '/workspace-b' }),
    ).toBeNull();
  });

  it('validates the referenced receipt through the shared raw-row decoder', () => {
    const { store, client } = openStore();
    accept(store);
    client.exec(`UPDATE external_event_receipts SET accepted_at = x'313233'`);
    expect(() => readSequence(store)).toThrow(
      'Stored external event receipt is invalid: timestamp.',
    );
  });

  it('refuses malformed UTF-8 in the mark even when decoding with replacement would match its receipt', () => {
    const { client, store } = openStore();
    const receiptId = accept(
      store,
      receiptInput({ upstreamEventId: 'delivery-\ufffd' }),
    );
    client.exec(
      `UPDATE external_object_sequences SET upstream_event_id = CAST(x'64656C69766572792D80' AS TEXT)`,
    );
    expect(
      store.externalEventReceiptStatus(route.workspaceIdentity, receiptId)
        ?.upstreamEventId,
    ).toBe('delivery-\ufffd');
    expect(() => readSequence(store)).toThrow(
      'Stored external object sequence is invalid.',
    );
    const work = vi.fn(() => ({ outcome: 'held' as const }));
    expect(() =>
      store.withExternalEventReceipt(
        receiptInput({ upstreamEventId: 'delivery-43', objectSequence: 43 }),
        work,
      ),
    ).toThrow('Stored external object sequence is invalid.');
    expect(work).not.toHaveBeenCalled();
  });

  it.each(['malformed-id', '8' + '0'.repeat(25), '0'.repeat(25) + 'I'])(
    'refuses malformed stored ULIDs (%s)',
    (invalidId) => {
      const { client, store } = openStore();
      const receiptId = accept(store);
      const markId = client
        .prepare('SELECT id FROM external_object_sequences')
        .pluck()
        .get();
      client
        .prepare('UPDATE external_object_sequences SET id = ?')
        .run(invalidId);
      expect(() => readSequence(store)).toThrow(
        'Stored external object sequence is invalid.',
      );
      client
        .prepare('UPDATE external_object_sequences SET id = ?, receipt_id = ?')
        .run(markId, invalidId);
      client
        .prepare('UPDATE external_event_receipts SET id = ?')
        .run(invalidId);
      expect(
        store.externalEventReceiptStatus(route.workspaceIdentity, receiptId),
      ).toBeNull();
      expect(() =>
        store.externalEventReceiptStatus(route.workspaceIdentity, invalidId),
      ).toThrow(
        'Stored external event receipt is invalid: identity or semantic hash.',
      );
      expect(() => readSequence(store)).toThrow(
        'Stored external object sequence is invalid.',
      );
    },
  );

  it('refuses a mark pointing to a receipt in another workspace before decoding it', () => {
    const { store, client } = openStore();
    accept(store);
    const other = accept(store, receiptInput({}, '/workspace-b'));
    client
      .prepare(
        'UPDATE external_object_sequences SET receipt_id = ? WHERE workspace_identity = ?',
      )
      .run(other, route.workspaceIdentity);
    expect(() => readSequence(store)).toThrow(
      'Stored external object sequence is invalid.',
    );
    client
      .prepare(
        'UPDATE external_event_receipts SET accepted_at = ? WHERE id = ?',
      )
      .run('PRIVATE', other);
    expect(() => readSequence(store)).toThrow(
      'Stored external object sequence is invalid.',
    );
  });

  it('reads both rows from one snapshot as another connection commits', () => {
    const dbPath = receiptScratchDb();
    const writer = openStore(dbPath);
    const reader = openStore(dbPath);
    const oldReceipt = accept(writer.store);
    const newer = receiptInput({
      upstreamEventId: 'delivery-43',
      objectSequence: 43,
    });
    const prepare = reader.client.prepare.bind(reader.client);
    let newReceipt: string | undefined;
    const intercept = vi
      .spyOn(reader.client, 'prepare')
      .mockImplementation((statement) => {
        if (!newReceipt && statement.includes('FROM external_event_receipts')) {
          const accepted = writer.store.withExternalEventReceipt(
            newer,
            () => {
              writer.client
                .prepare('DELETE FROM external_event_receipts WHERE id = ?')
                .run(oldReceipt);
              return { outcome: 'held' };
            },
            RECEIPT_MATERIALIZED_AT,
          );
          if (accepted.decision !== 'accepted')
            throw new Error('expected competing acceptance');
          newReceipt = accepted.receipt.receiptId;
        }
        return prepare(statement);
      });
    try {
      expect(readSequence(reader.store)).toMatchObject({
        highestSequence: 42,
        receiptId: oldReceipt,
      });
    } finally {
      intercept.mockRestore();
    }
    expect(newReceipt).toBeDefined();
    expect(readSequence(reader.store)).toMatchObject({
      highestSequence: 43,
      receiptId: newReceipt,
    });
    expect(
      reader.store.externalEventReceiptStatus(
        route.workspaceIdentity,
        oldReceipt,
      ),
    ).toBeNull();
  });
});

describe('lookup identifiers', () => {
  it('refuses malformed Unicode before SQLite can alias a valid lookup key', () => {
    const { store } = openStore();
    const good = {
      workspaceIdentity: '/workspace/\ufffd',
      monitorId: 'monitor-\ufffd',
      source: 'source-\ufffd',
      objectId: 'object-\ufffd',
    };
    const { workspaceIdentity, ...dimensions } = good;
    const receiptId = accept(
      store,
      receiptInput(dimensions, workspaceIdentity),
    );
    expect(
      store.externalEventReceiptStatus(workspaceIdentity, receiptId)?.receiptId,
    ).toBe(receiptId);
    expect(readSequence(store, good)?.receiptId).toBe(receiptId);
    for (const illFormed of ['\ud800', '\udfff']) {
      const bad = workspaceIdentity.replace('\ufffd', illFormed);
      expect(() => store.externalEventReceiptStatus(bad, receiptId)).toThrow(
        TypeError,
      );
      for (const field of [
        'workspaceIdentity',
        'monitorId',
        'source',
        'objectId',
      ] as const) {
        expect(() =>
          readSequence(store, {
            ...good,
            [field]: good[field].replace('\ufffd', illFormed),
          }),
        ).toThrow(TypeError);
      }
      expect(() =>
        store.externalEventReceiptStatus(workspaceIdentity, illFormed),
      ).toThrow(TypeError);
    }
  });

  it('refuses empty strings and runtime values that SQLite would coerce', () => {
    const { store } = openStore();
    for (const invalid of ['', 1, null, Buffer.from('key')]) {
      const key = invalid as string;
      expect(() =>
        store.externalEventReceiptStatus(route.workspaceIdentity, key),
      ).toThrow(TypeError);
      expect(() => store.externalEventReceiptStatus(key, 'missing')).toThrow(
        TypeError,
      );
      expect(() =>
        readSequence(store, { ...route, workspaceIdentity: key }),
      ).toThrow(TypeError);
    }
  });
});

describe('sequence reads from receipt work', () => {
  it('sees a matching reservation only on the accepting connection', () => {
    const dbPath = receiptScratchDb();
    const writer = openStore(dbPath).store;
    const reader = openStore(dbPath).store;
    const decision = writer.withExternalEventReceipt(
      receiptInput(),
      ({ receiptId }) => {
        expect(readSequence(writer)).toEqual({
          ...route,
          highestSequence: 42,
          receiptId,
          upstreamEventId: 'delivery-42',
          updatedAt: RECEIPT_NOW,
        });
        expect(
          writer.externalEventReceiptStatus(route.workspaceIdentity, receiptId),
        ).toBeNull();
        expect(readSequence(reader)).toBeNull();
        expect(
          reader.externalEventReceiptStatus(route.workspaceIdentity, receiptId),
        ).toBeNull();
        return { outcome: 'held' };
      },
      RECEIPT_NOW,
    );
    if (decision.decision !== 'accepted')
      throw new Error('expected acceptance');
    expect(readSequence(reader)?.receiptId).toBe(decision.receipt.receiptId);
    expect(
      reader.externalEventReceiptStatus(
        route.workspaceIdentity,
        decision.receipt.receiptId,
      ),
    ).toEqual(decision.receipt);
  });

  it('refuses a pending receipt ID that is stored in another workspace', () => {
    const { store, client } = openStore();
    const otherWorkspace = '/workspace-b';
    const foreign = accept(store, receiptInput({}, otherWorkspace));
    expect(() =>
      store.withExternalEventReceipt(
        receiptInput(),
        ({ receiptId }) => {
          client
            .prepare('UPDATE external_event_receipts SET id = ? WHERE id = ?')
            .run(receiptId, foreign);
          readSequence(store);
          return { outcome: 'held' };
        },
        RECEIPT_NOW,
      ),
    ).toThrow('Stored external object sequence is invalid.');
    expect(readSequence(store)).toBeNull();
    expect(
      store.externalEventReceiptStatus(otherWorkspace, foreign)?.receiptId,
    ).toBe(foreign);
  });

  it('refuses a nonmatching reservation during work and after rollback', () => {
    const { store, client } = openStore();
    let rolledBackId = '';
    expect(() =>
      store.withExternalEventReceipt(
        receiptInput(),
        ({ receiptId }) => {
          rolledBackId = receiptId;
          client.exec(
            'UPDATE external_object_sequences SET highest_sequence = 41',
          );
          readSequence(store);
          return { outcome: 'held' };
        },
        RECEIPT_NOW,
      ),
    ).toThrow('Stored external object sequence is invalid.');
    expect(readSequence(store)).toBeNull();
    client
      .prepare(
        `INSERT INTO external_object_sequences
      (id, workspace_identity, monitor_id, source, object_id, highest_sequence, receipt_id, upstream_event_id, updated_at)
      VALUES ('01M6BFP5G00000000000000002', @workspaceIdentity, @monitorId, @source, @objectId, 42, @rolledBackId, 'delivery-42', 0)`,
      )
      .run({ ...route, rolledBackId });
    expect(() => readSequence(store)).toThrow(
      'Stored external object sequence is invalid.',
    );
  });
});
