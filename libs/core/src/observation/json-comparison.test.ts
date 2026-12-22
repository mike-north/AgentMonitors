import { describe, expect, it, vi } from 'vitest';
import { canonicalizeJson, parseJsonExactIntegers } from '../index.js';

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

describe('parseJsonExactIntegers', () => {
  const same = (a: string, b: string): boolean =>
    canonicalizeJson(parseJsonExactIntegers(a)) ===
    canonicalizeJson(parseJsonExactIntegers(b));

  it('separates integers that a number would round together', () => {
    expect(same('[9007199254740992]', '[9007199254740993]')).toBe(false);
  });

  it('uses the slower exact parse only for text that can hold an unsafe integer', () => {
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(parseJsonExactIntegers('{"id":999999999999999}')).toEqual({
        id: 999999999999999,
      });
      expect(parse.mock.lastCall).toHaveLength(1);
      parseJsonExactIntegers('{"id":9007199254740993}');
      expect(parse.mock.lastCall).toHaveLength(2);
    } finally {
      parse.mockRestore();
    }
  });

  it('does not equate a large integer with a string of its digits', () => {
    expect(same('[9007199254740993]', '["9007199254740993"]')).toBe(false);
  });

  it('keeps equal the spellings of a number that JSON.parse keeps equal', () => {
    expect(same('[1,100,9007199254740992]', '[1.0,1e2,9007199254740992]')).toBe(
      true,
    );
  });
});
