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
