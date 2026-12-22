/**
 * Marks a string that stands for an integer literal a `number` cannot hold. It
 * uses a private-use character so it does not collide with ordinary strings.
 */
const EXACT_INTEGER = '\uE000int\uE000';

/**
 * Parse JSON for comparison without rounding large integers.
 *
 * @remarks
 * An integer literal that a `number` would round, such as `9007199254740993`,
 * is returned as an opaque marked string, so that it differs from its
 * neighbours and from a string of the same digits. Every other value is what
 * `JSON.parse` returns, so `1`, `1.0` and `1e0` stay equal. The result is for
 * comparing and keying, not for delivering to a consumer.
 *
 * @public
 */
export function parseJsonExactIntegers(text: string): unknown {
  // The smallest unsafe integer has 16 digits, and a reviver is many times
  // slower than a plain parse.
  if (!/\d{16}/.test(text)) return JSON.parse(text) as unknown;
  return JSON.parse(
    text,
    (_key, value: unknown, context?: { source?: string }): unknown => {
      const source = context?.source;
      return typeof value === 'number' &&
        source !== undefined &&
        !Number.isSafeInteger(value) &&
        /^-?\d+$/.test(source) &&
        String(value) !== source
        ? `${EXACT_INTEGER}${source}`
        : value;
    },
  ) as unknown;
}

/**
 * Restore the digits of marked integers in text built from a
 * {@link parseJsonExactIntegers} result.
 *
 * @internal
 */
export function unmarkExactIntegers(text: string): string {
  return text
    .replaceAll(/"\uE000int\uE000(-?\d+)"/g, '$1')
    .replaceAll(EXACT_INTEGER, '');
}

/**
 * Serialize a parsed JSON value for comparison. Object key order is ignored
 * recursively, and array element order is preserved.
 *
 * @remarks
 * Uses the polling sources' existing normalization, which omits object
 * properties named `__proto__`.
 *
 * @public
 */
export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

/**
 * Recursively sort object keys while preserving the order of array elements.
 *
 * @internal
 */
export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}
