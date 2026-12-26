import { describe, expect, it } from 'vitest';
import { parseMonitor } from '../parser/parse-monitor.js';
import { monitorKeyWarnings } from './unknown-keys.js';

function warnings(scopeSchema: Record<string, unknown>): string[] {
  const parsed = parseMonitor(
    '---\nwatch:\n  type: custom\n  urll: x\n  extra-1: y\n---\n',
    '/m/a/MONITOR.md',
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return monitorKeyWarnings(parsed.monitor, { name: 'custom', scopeSchema });
}

describe('monitorKeyWarnings', () => {
  it('compares watch keys with those the schema and its branches declare', () => {
    expect(
      warnings({
        anyOf: [{ properties: { url: {} } }],
        patternProperties: { '^extra-': {} },
      }),
    ).toStrictEqual([
      'watch.urll: unknown key for source "custom", ignored. Did you mean "url"?',
    ]);
  });

  it.each([
    ['declares no keys', { type: 'object' }],
    [
      'governs extra keys itself',
      { properties: { url: {} }, additionalProperties: true },
    ],
  ])('stays quiet when the schema %s', (_name, schema) => {
    expect(warnings(schema)).toStrictEqual([]);
  });
});
