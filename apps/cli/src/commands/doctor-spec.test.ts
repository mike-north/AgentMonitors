/** The doctor reference must describe the published route and reach values. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('documents per-lead coverage and every JSON reach value', () => {
  const reference = readFileSync(
    resolve(import.meta.dirname, '../../../../docs/specs/005-cli-reference.md'),
    'utf8',
  );
  const integration = readFileSync(
    resolve(
      import.meta.dirname,
      '../../../../docs/specs/006-agent-integration.md',
    ),
    'utf8',
  );
  expect(reference).toContain('hook|channel|both|codex|mixed|unverified|none');
  expect(reference).toContain('a later diagnosis connection failure');
  expect(reference).toContain('Claude-only workspace with no transport record');
  const table =
    reference.split('| Problem code')[1]?.split('**`pipelineProblems[]`')[0] ??
    '';
  const pipeline =
    reference
      .split('**`pipelineProblems[]`')[1]
      ?.split('**`delivery-diagnosis-unavailable`')[0] ?? '';
  expect(table).toContain('`registry-unverified`');
  expect(pipeline).toContain('`registry-unverified`');
  expect(reference).toContain('verified push remains visible per lead');
  expect(reference).toContain('diagnosis for that lead was not obtained');
  expect(reference).toContain('final recipient snapshot could not be obtained');
  expect(reference).not.toContain(
    'some transport is listening AND delivery is not currently blocked',
  );
  expect(integration).not.toContain(
    'when the binding is verified, otherwise hooks only',
  );
  expect(integration).toContain('active-turn-only');
});
