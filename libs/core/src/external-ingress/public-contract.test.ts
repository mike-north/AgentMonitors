/**
 * Public-entry-point consumer behavior for 002 section 2.6 and 004 section 2.15.
 * The compiled package and its trimmed declarations are the consumer boundary.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import * as core from '@agentmonitors/core';
import { envelope } from './contract.fixtures.js';
import { receiptInput } from './persistence.fixtures.js';

/** Compile virtual consumer source inside this package, with normal exports resolution. */
function consumerDiagnostics(source: string): readonly ts.Diagnostic[] {
  const file = fileURLToPath(new URL('../../consumer.ts', import.meta.url));
  const options: ts.CompilerOptions = {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, onError, shouldCreate) =>
    name === file
      ? ts.createSourceFile(file, source, languageVersion)
      : original(name, languageVersion, onError, shouldCreate);
  return ts.getPreEmitDiagnostics(ts.createProgram([file], options, host));
}

describe('public external envelope contract', () => {
  it('validates and computes deterministic identity through ESM and CJS entry points', () => {
    const cjs = createRequire(import.meta.url)(
      '@agentmonitors/core',
    ) as typeof core;
    for (const api of [core, cjs]) {
      const result = api.validateExternalEventEnvelope(envelope());
      expect(result.success).toBe(true);
      if (!result.success) throw new Error(result.error.message);
      expect(JSON.parse(result.canonicalJson)).toEqual(result.envelope);
      const reordered = api.validateExternalEventEnvelope({
        ...result.envelope,
        state: { total: 12, completed: 12, status: 'passed' },
      });
      expect(reordered.success).toBe(true);
      if (!reordered.success) throw new Error(reordered.error.message);
      expect(reordered.canonicalJson).toBe(result.canonicalJson);
      expect(
        api.externalEventSemanticHash({
          ...result.envelope,
          resumeToken: 'next',
        }),
      ).toBe(api.externalEventSemanticHash(result.envelope));
      expect(api.externalEventObjectKey('source', 'object')).toBe(
        'external:["source","object"]',
      );
      const wider = { ...result.envelope, extra: true };
      expect(api.externalEventSemanticHash(wider)).toBe(
        api.externalEventSemanticHash(result.envelope),
      );
    }
  });

  it('publishes only implemented envelope, validation and identity values', () => {
    expect(
      Object.keys(core)
        .filter((name) => /^(external|EXTERNAL|canonicalJson)/.test(name))
        .sort(),
    ).toEqual(
      [
        'EXTERNAL_EVENT_SCHEMA',
        'externalEventLimits',
        'externalEventObjectKey',
        'externalEventReservedScopeKeys',
        'externalEventSemanticHash',
      ].sort(),
    );
    expect(core).not.toHaveProperty('canonicalJsonStringify');
    expect(core).not.toHaveProperty('assertExternalJsonValue');
    expect(core).not.toHaveProperty('envelopeJsonBytes');
  });

  it('exports composable documented types and literal limits without speculative ingestion types', () => {
    const diagnostics = consumerDiagnostics(`
      import { externalEventLimits, validateExternalEventEnvelope } from '@agentmonitors/core';
      import type { ExternalEventEnvelope, ExternalEventErrorCode, ExternalJsonValue } from '@agentmonitors/core';
      // @ts-expect-error Ingestion has no public producer yet.
      import type { ExternalEventIngestInput, ExternalEventIngestResult, ExternalEventOutcome, ExternalEventDisposition } from '@agentmonitors/core';
      declare const event: ExternalEventEnvelope;
      const json: ExternalJsonValue = event;
      JSON.stringify(json);
      // @ts-expect-error General canonical encoding is an internal implementation detail.
      import { canonicalJsonStringify } from '@agentmonitors/core';
      const envelopeBytes: 262144 = externalEventLimits.envelopeBytes;
      const scopeBytes: 32768 = externalEventLimits.scopeBytes;
      type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
      const exactKinds: Same<ExternalEventEnvelope['changeKind'], 'created' | 'modified' | 'deleted' | 'descoped'> = true;
      const exactCodes: Same<ExternalEventErrorCode, 'invalid_envelope' | 'unsupported_schema' | 'payload_too_large'> = true;
      // @ts-expect-error Version 1 has a closed change classification.
      const kind: ExternalEventEnvelope['changeKind'] = 'updated';
      // @ts-expect-error Only implemented validation errors are published.
      const code: ExternalEventErrorCode = 'daemon_busy';
      const result = validateExternalEventEnvelope(event);
      if (!result.success) { const permanent: boolean = result.error.retryable; }
    `);
    expect(
      diagnostics.map((d) =>
        ts.flattenDiagnosticMessageText(d.messageText, '\n'),
      ),
    ).toEqual([]);
  });

  it('records the new surface without undocumented declarations or internal release tags', () => {
    const report = readFileSync(
      new URL('../../api-report/core.api.md', import.meta.url),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const start = report.indexOf(
      '// @public\nexport const EXTERNAL_EVENT_SCHEMA',
    );
    const end = report.indexOf(
      '// @public (undocumented)\nexport function fingerprintText',
      start,
    );
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(report.slice(start, end)).not.toMatch(
      /undocumented|@internal|Warning:/,
    );
    expect(report).not.toMatch(
      /export (?:interface|type) ExternalEvent(?:Ingest|Outcome|Disposition)/,
    );
    expect(report).not.toContain('export function canonicalJsonStringify');
  });

  it('cannot weaken any limit through exported runtime metadata', () => {
    expect(Object.isFrozen(core.externalEventLimits)).toBe(true);
    for (const key of Object.keys(core.externalEventLimits)) {
      const before = Reflect.get(core.externalEventLimits, key);
      expect(Reflect.set(core.externalEventLimits, key, 999999)).toBe(false);
      expect(Reflect.get(core.externalEventLimits, key)).toBe(before);
    }
    expect(
      core.validateExternalEventEnvelope(
        envelope({ monitorId: 'x'.repeat(513) }),
      ),
    ).toMatchObject({
      success: false,
      error: { code: 'payload_too_large', retryable: false },
    });
  });
});

describe('public external receipt operation', () => {
  it('publishes the scope and caller obligations of the callback guard', () => {
    const declarations = ts.createSourceFile(
      'public.d.ts',
      readFileSync(new URL('../../dist/public.d.ts', import.meta.url), 'utf8'),
      ts.ScriptTarget.ES2022,
    );
    const operation = declarations.statements.find(
      (node) =>
        ts.isTypeAliasDeclaration(node) &&
        node.name.text === 'ExternalEventReceiptOperation',
    );
    if (!operation)
      throw new Error('expected the public receipt operation declaration');
    const docs = declarations.text
      .slice(operation.getFullStart(), operation.getStart(declarations))
      .replace(/\s*\n\s*\*\s*/g, ' ');
    expect(docs).toContain("callback's own async context");
    expect(docs).toContain('pre-existing async scope');
    expect(docs).toContain('The caller must keep all durable work synchronous');
  });

  it('accepts, replays, and reads receipts and sequences with both entry points', () => {
    const cjs = createRequire(import.meta.url)(
      '@agentmonitors/core',
    ) as typeof core;
    for (const api of [core, cjs]) {
      const store = new api.RuntimeStore(api.createDb(':memory:'));
      const first = store.withExternalEventReceipt(receiptInput(), () => ({
        outcome: 'held',
      }));
      expect(first.decision).toBe('accepted');
      if (first.decision !== 'accepted')
        throw new Error('expected an accepted receipt');
      expect(
        store.withExternalEventReceipt(receiptInput(), () => {
          throw new Error('unexpected work');
        }),
      ).toEqual({ decision: 'duplicate', receipt: first.receipt });
      const {
        workspaceIdentity,
        envelope: {
          monitorId,
          source,
          objectId,
          objectSequence,
          upstreamEventId,
        },
      } = receiptInput();
      expect(
        store.externalEventReceiptStatus(
          workspaceIdentity,
          first.receipt.receiptId,
        ),
      ).toEqual(first.receipt);
      expect(
        store.externalObjectSequence(
          workspaceIdentity,
          monitorId,
          source,
          objectId,
        ),
      ).toEqual({
        workspaceIdentity,
        monitorId,
        source,
        objectId,
        highestSequence: objectSequence,
        receiptId: first.receipt.receiptId,
        upstreamEventId,
        updatedAt: first.receipt.updatedAt,
      });
    }
  });

  it('publishes concrete types for the synchronous operation, context and decisions', () => {
    const diagnostics = consumerDiagnostics(`
      import { RuntimeStore, createDb } from '@agentmonitors/core';
      import type {
        ExternalEventEnvelope, ExternalEventReceiptCompletion, ExternalEventReceiptContext,
        ExternalEventReceiptDecision, ExternalEventReceiptInput, ExternalEventReceiptOperation,
        ExternalEventReceiptOutcome, ExternalEventReceiptRecord,
        ExternalObjectSequenceRecord,
      } from '@agentmonitors/core';
      type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
      const envelope: Same<ExternalEventReceiptInput['envelope'], ExternalEventEnvelope> = true;
      const context: Same<Parameters<ExternalEventReceiptOperation>[0], ExternalEventReceiptContext> = true;
      const completion: Same<ReturnType<ExternalEventReceiptOperation>, ExternalEventReceiptCompletion> = true;
      const outcome: Same<ExternalEventReceiptRecord['outcome'], ExternalEventReceiptOutcome> = true;
      const exactOutcome: Same<ExternalEventReceiptOutcome, 'materialized' | 'held' | 'suppressed' | 'stale' | 'failed'> = true;
      const decisions: Same<ExternalEventReceiptDecision['decision'], 'accepted' | 'duplicate' | 'conflict'> = true;
      const receiptQuery: Same<ReturnType<RuntimeStore['externalEventReceiptStatus']>, ExternalEventReceiptRecord | null> = true;
      const sequenceQuery: Same<ReturnType<RuntimeStore['externalObjectSequence']>, ExternalObjectSequenceRecord | null> = true;
      const sequenceKeys: Same<keyof ExternalObjectSequenceRecord, 'workspaceIdentity' | 'monitorId' | 'source' | 'objectId' | 'highestSequence' | 'receiptId' | 'upstreamEventId' | 'updatedAt'> = true;
      const sequenceTime: Same<ExternalObjectSequenceRecord['updatedAt'], Date> = true;
      const sequenceNumber: Same<ExternalObjectSequenceRecord['highestSequence'], number> = true;
      const store = new RuntimeStore(createDb(':memory:'));
      declare const input: ExternalEventReceiptInput;
      const result: ExternalEventReceiptDecision = store.withExternalEventReceipt(input, ({ receiptId, acceptedAt }) => {
        const id: string = receiptId;
        const time: Date = acceptedAt;
        return { outcome: 'held' };
      });
      if (result.decision !== 'conflict') {
        // @ts-expect-error The receipt does not expose its semantic hash.
        const hash = result.receipt.semanticHash;
      }
      // @ts-expect-error Failed is never an initial outcome.
      store.withExternalEventReceipt(input, () => ({ outcome: 'failed' }));
      // @ts-expect-error Materialized work names at least one event.
      store.withExternalEventReceipt(input, () => ({ outcome: 'materialized', eventIds: [] }));
      // @ts-expect-error The operation must complete synchronously.
      store.withExternalEventReceipt(input, async () => ({ outcome: 'held' as const }));
      const thenable = { outcome: 'held' as const, then() {} };
      // @ts-expect-error A synchronous-looking completion cannot also be a thenable.
      store.withExternalEventReceipt(input, () => thenable);
      // @ts-expect-error A receipt lookup must name a workspace and a receipt ID.
      store.externalEventReceiptStatus('receipt-id');
      // @ts-expect-error A sequence lookup must name all four dimensions.
      store.externalObjectSequence('/ws', 'monitor', 'source');
    `);
    expect(
      diagnostics.map((d) =>
        ts.flattenDiagnosticMessageText(d.messageText, '\n'),
      ),
    ).toEqual([]);
  });
});
