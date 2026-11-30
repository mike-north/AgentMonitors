import { describe, expect, it } from 'vitest';
import { canonicalizeJson } from '../index.js';

describe('canonicalizeJson', () => {
  it('ignores nested object key order, including inside arrays', () => {
    const first: unknown = JSON.parse('{"z":0,"items":[{"b":2,"a":1}]}');
    const second: unknown = JSON.parse('{"items":[{"a":1,"b":2}],"z":0}');
    const expected = '{"items":[{"a":1,"b":2}],"z":0}';

    expect(canonicalizeJson(first)).toBe(expected);
    expect(canonicalizeJson(second)).toBe(expected);
  });

  it('preserves array order', () => {
    expect(canonicalizeJson({ items: [1, 2] })).toBe('{"items":[1,2]}');
    expect(canonicalizeJson({ items: [2, 1] })).toBe('{"items":[2,1]}');
  });

  it.each([
    [null, 'null'],
    [true, 'true'],
    [false, 'false'],
    [42, '42'],
    ['42', '"42"'],
  ])('serializes the primitive %j as %s', (value, expected) => {
    expect(canonicalizeJson(value)).toBe(expected);
  });
});
