/**
 * Author-facing wording for monitor validation messages (004 §2.2): fields are
 * named by their YAML path, short offending values are echoed, and type
 * mismatches carry a one-line fix.
 */

/** Longest rendered value echoed back to the author. */
const MAX_ECHO_LENGTH = 60;
const SENSITIVE_FIELD =
  /auth|token|secret|passw|cookie|header|credential|api[-_]?key/i;
const SENSITIVE_VALUE = /bearer |token|secret|passw|api[-_]?key|:\/\/[^/\s]*@/i;
/** Well-known credential shapes that carry no telltale word. */
const TOKEN_PREFIX =
  /gh[pousr]_|github_pat_|glpat-|(?<![A-Za-z0-9])(?:sk|rk|npm)[-_]|xox[abeoprs]-|A[KS]IA[0-9A-Z]{16}|AIza|eyJ[\w-]+\./;
/** Long opaque runs: URL-safe (20+) or base64 with `+` and `/` (32+). */
const OPAQUE_RUNS = [/[\w-]{20,}/g, /[A-Za-z0-9+/]{32,}/g];

/** Whether text could hold a credential. Errs towards not echoing. */
function looksSecret(text: string): boolean {
  return (
    SENSITIVE_VALUE.test(text) ||
    TOKEN_PREFIX.test(text) ||
    OPAQUE_RUNS.some((pattern) =>
      (text.match(pattern) ?? []).some(
        (run) => /\d/.test(run) && /[A-Za-z]/.test(run),
      ),
    )
  );
}

/** Render a path as an author would read it in YAML: `watch.command[0]`. @internal */
export function yamlPath(segments: readonly PropertyKey[]): string {
  let path = '';
  for (const segment of segments) {
    if (typeof segment === 'number') path += `[${String(segment)}]`;
    else path += path === '' ? String(segment) : `.${String(segment)}`;
  }
  return path;
}

/** The value authored at `segments`, or `undefined` when nothing is there. @internal */
export function valueAt(
  root: unknown,
  segments: readonly PropertyKey[],
): unknown {
  let value = root;
  for (const segment of segments) {
    if (value === null || typeof value !== 'object') return undefined;
    if (!Object.hasOwn(value, segment)) return undefined;
    value = (value as Record<PropertyKey, unknown>)[segment];
  }
  return value;
}

function isScalar(value: unknown): boolean {
  return (
    value === null || ['string', 'number', 'boolean'].includes(typeof value)
  );
}

/**
 * The offending value as JSON, only when it is short, is a scalar or a list of
 * scalars, and does not look like a credential. Diagnostics are persisted, so a
 * secret must not be copied into them.
 * @internal
 */
export function echoValue(
  value: unknown,
  path: readonly PropertyKey[],
): string | undefined {
  if (!(isScalar(value) || (Array.isArray(value) && value.every(isScalar)))) {
    return undefined;
  }
  if (path.some((segment) => SENSITIVE_FIELD.test(String(segment)))) {
    return undefined;
  }
  const text = JSON.stringify(value);
  return text.length > MAX_ECHO_LENGTH || looksSecret(text) ? undefined : text;
}

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'date';
  return typeof value;
}

function typeFix(
  path: readonly PropertyKey[],
  expected: readonly string[],
  value: unknown,
): string {
  if (expected.includes('array')) {
    return path.at(-1) === 'command'
      ? ' Use an argv array, e.g. ["git", "status"], or ["sh", "-c", "…"] for a pipeline.'
      : ' Use a list, e.g. ["…"].';
  }
  if (expected.includes('object')) {
    return ' Write it as nested "key: value" lines.';
  }
  if (expected.includes('string') && isScalar(value) && value !== null) {
    return ' Quote the value to make it a string.';
  }
  if (typeof value === 'string') {
    if (expected.includes('boolean')) return ' Write true or false unquoted.';
    if (expected.includes('number') || expected.includes('integer')) {
      return ' Write a number without quotes.';
    }
  }
  return '';
}

/** `<path>: expected <type>, got <type> <value>. <fix>` @internal */
export function typeMismatchMessage(
  path: readonly PropertyKey[],
  expected: readonly string[],
  value: unknown,
): string {
  const echoed = value === null ? undefined : echoValue(value, path);
  return `${yamlPath(path)}: expected ${expected.join(' or ')}, got ${typeName(value)}${echoed === undefined ? '' : ` ${echoed}`}.${typeFix(path, expected, value)}`;
}

/** Append `(got …)` to a message when the value is safe and short. @internal */
export function withValue(
  message: string,
  path: readonly PropertyKey[],
  value: unknown,
): string {
  const echoed = value === undefined ? undefined : echoValue(value, path);
  return echoed === undefined
    ? message
    : `${message.replace(/\.$/, '')} (got ${echoed})`;
}

/** Wording shared by every authored cron expression (001 §3.1). @internal */
export const NEVER_MATCHING_CRON =
  'Can never match, so it would never fire: check each field, e.g. February has no day 30.';

/** Edit distance counting an adjacent transposition as one edit. */
function distance(a: string, b: string): number {
  let previous: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      let best = Math.min(
        (row[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, (previous[j - 2] ?? 0) + 1);
      }
      next.push(best);
    }
    previous = row;
    row = next;
  }
  return row[b.length] ?? 0;
}

/** The candidate that `key` is evidently a misspelling of, if any. @internal */
export function closestKey(
  candidates: readonly string[],
  key: string,
): string | undefined {
  // Short keys tolerate one edit; two would relate unrelated words.
  const limit = key.length <= 4 ? 1 : 2;
  let best: string | undefined;
  let bestDistance = limit + 1;
  for (const candidate of candidates) {
    if (Math.abs(candidate.length - key.length) >= bestDistance) continue;
    const found = distance(key.toLowerCase(), candidate.toLowerCase());
    if (found < bestDistance) {
      best = candidate;
      bestDistance = found;
    }
  }
  return best;
}
